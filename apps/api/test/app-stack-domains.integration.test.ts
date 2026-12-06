import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST } from "@hosting-panel/contracts";
import {
  and,
  appStackDomains,
  appStackRevisions,
  appStacks,
  auditEvents,
  eq,
  newAppEntityId,
  operations,
  resourceQuotas,
  sites,
  sql,
  tlsCertificates,
  tlsCertificateVersions,
} from "@hosting-panel/database";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { AppStackObserverService } from "../src/app-stacks/app-stack-observer.service.js";
import { APP_STACK_ANSWER_WAIT_MS } from "../src/app-stacks/app-stack-runtime-policy.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { MANUAL_CERT_RETRY_GAP_MS, orderGapPassed } from "../src/sites/domain-policy.js";
import { driveAnswerWait } from "./fixtures/answer-wait-clock.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

const CONFLICT =
  "This web address is already used by another site or by the panel. Remove it from the other site first, or ask your administrator.";
const SITE = {
  name: "Hotel Bella",
  domain: "hotel.it",
  title: "Hotel Bella Vista",
  adminUser: "admin",
  adminEmail: "admin@hotel.it",
  adminPassword: "canary-Pass-123456",
};

function expectRefusal(res: Reply, status: number, code: string, detail?: Json): void {
  expect(res.status, res.raw).toBe(status);
  expect(res.body.error.code).toBe(code);
  if (detail) expect(res.body.error.details).toContainEqual(expect.objectContaining(detail));
}

describe("application stack domains HTTP API (H6)", () => {
  let h: AppStackHarness;
  let notes: string;
  let web: string;
  let reconcile: MockInstance<AppStackObserverService["reconcileStack"]>;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    notes = (await h.publish()).versionId;
    web = (await h.publish(APP_BUILT_IN_TEMPLATES[0]!.source)).versionId;
    reconcile = vi.spyOn(h.app.nestApp.get(AppStackObserverService), "reconcileStack").mockResolvedValue(undefined);
  }, 120_000);

  beforeEach(() => {
    reconcile.mockClear();
  });

  afterAll(async () => {
    await h?.close();
  });

  const base = (c: HarnessCustomer, stackId: string) => `/v1/organizations/${c.orgId}/app-stacks/${stackId}/domains`;
  const add = (stackId: string, body: Json, c: HarnessCustomer = h.a) => h.call(c.token, "POST", base(c, stackId), body);
  const appDomain = (hostname: string) => ({ hostname, componentKey: "app", port: 8080 });
  const rows = (stackId: string) => h.dbClient.db.select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));
  const audits = (action: string, targetId: string) =>
    h.dbClient.db.select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, targetId)));

  const createStack = (c: HarnessCustomer, templateVersionId: string, deploy: boolean) =>
    h.call(c.token, "POST", `/v1/organizations/${c.orgId}/app-stacks`, { templateVersionId, name: `app-${randomUUID().slice(0, 8)}`, deploy }, {
      "Idempotency-Key": randomUUID(),
    });

  async function draft(c: HarnessCustomer = h.a): Promise<string> {
    const res = await createStack(c, notes, false);
    expect(res.status, res.raw).toBe(201);
    return res.body.data.stackId as string;
  }

  it("adds a pending address with one audit row, a repeat adds nothing, and reconciles once per write", async () => {
    const stackId = await draft();
    const res = await add(stackId, appDomain("notes.example.test"));
    expect(res.status, res.raw).toBe(201);
    expect(res.body.data).toEqual([
      expect.objectContaining({ hostname: "notes.example.test", componentKey: "app", port: 8080, status: "pending", certificateStatus: "none" }),
    ]);
    const [row] = await rows(stackId);
    expect(res.body.data[0].id).toBe(row!.id);
    const [audit] = await audits("app.stack.domain.assign", stackId);
    expect(audit!.details).toMatchObject({ domainId: row!.id, hostname: "notes.example.test", componentKey: "app", internalPort: 8080 });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [row!.id] });

    const again = await add(stackId, appDomain("Notes.Example.Test"));
    expect(again.status, again.raw).toBe(201);
    expect(again.body.data).toEqual(res.body.data);
    expect(await rows(stackId)).toHaveLength(1);
    expect(await audits("app.stack.domain.assign", stackId)).toHaveLength(1);
    expect(reconcile).toHaveBeenCalledTimes(1);

    const listed = await h.call(h.a.token, "GET", base(h.a, stackId));
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual(res.body.data);
  });

  it("targets the deployed plan's ingress of a stack that has a revision", async () => {
    const created = await createStack(h.a, web, true);
    expect(created.status, created.raw).toBe(202);
    const stackId = created.body.data.stackId as string;
    expect((await add(stackId, { hostname: "web.example.test", componentKey: "web", port: 8080 })).status).toBe(201);
    expectRefusal(await add(stackId, appDomain("web2.example.test")), 400, "VALIDATION_ERROR", { reason: "unknown_ingress" });
  });

  it("checks the target again under the stack lock: a plan committed after the first check decides", async () => {
    const created = await createStack(h.a, web, true);
    expect(created.status, created.raw).toBe(202);
    const stackId = created.body.data.stackId as string;
    const db = h.dbClient.db;
    const [current] = await db.select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId));
    const plan = current!.plan as Json;
    const revisionId = newAppEntityId("srev");
    const moved = {
      ...plan,
      revisionId,
      components: (plan.components as Json[]).map((c) => (c.key === "web" ? { ...c, expose: [8080, 8081] } : c)),
      ingress: [{ componentKey: "web", port: 8081 }],
    };
    // An upgrade that moves the address to port 8081 commits after the first check, before the add's transaction.
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (work, config) => {
      await db.insert(appStackRevisions).values({ ...current!, id: revisionId, revisionNumber: 2, plan: moved, createdAt: new Date() });
      await db.update(appStacks).set({ desiredRevisionId: revisionId }).where(eq(appStacks.id, stackId));
      return transaction(work, config);
    });
    try {
      expectRefusal(await add(stackId, { hostname: "moved.example.test", componentKey: "web", port: 8080 }), 400, "VALIDATION_ERROR", {
        field: "componentKey",
        reason: "unknown_ingress",
      });
    } finally {
      spy.mockRestore();
    }
    expect(await rows(stackId)).toHaveLength(0);
    expect(await audits("app.stack.domain.assign", stackId)).toHaveLength(0);
    expect((await add(stackId, { hostname: "moved.example.test", componentKey: "web", port: 8081 })).status).toBe(201);
  });

  it("refuses a pair that is not an ingress of the application", async () => {
    const stackId = await draft();
    expectRefusal(await add(stackId, { hostname: "c.example.test", componentKey: "cache", port: 6379 }), 400, "VALIDATION_ERROR", {
      field: "componentKey",
      reason: "unknown_ingress",
    });
    expectRefusal(await add(stackId, { hostname: "c.example.test", componentKey: "app", port: 9999 }), 400, "VALIDATION_ERROR", {
      reason: "unknown_ingress",
    });
    expect(await rows(stackId)).toHaveLength(0);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("refuses a hostname held by the panel, a site or another organisation's stack without naming the owner", async () => {
    const site = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/managed-sites`, SITE, { "Idempotency-Key": randomUUID() });
    expect(site.status, site.raw).toBe(202);
    const foreign = await draft(h.b);
    expect((await add(foreign, appDomain("luigi.example.test"), h.b)).status).toBe(201);
    const stackId = await draft();
    for (const hostname of ["panel.test", "hotel.it", "luigi.example.test"]) {
      const res = await add(stackId, appDomain(hostname));
      expectRefusal(res, 409, "DOMAIN_CONFLICT");
      expect(res.body.error.message).toBe(CONFLICT);
      expect(res.raw).not.toContain(h.b.orgId);
      expect(res.raw).not.toContain(foreign);
    }
    expect(await rows(stackId)).toHaveLength(0);

    // The trigger closes the other direction: a site asking for a stack hostname gets its own DOMAIN_CONFLICT.
    expect((await add(stackId, appDomain("mine.example.test"))).status).toBe(201);
    const siteAdd = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/managed-sites/${site.body.data.siteId as string}/domains`, {
      hostname: "mine.example.test",
    });
    expectRefusal(siteAdd, 409, "DOMAIN_CONFLICT");
    expect(siteAdd.body.error.message).toBe(CONFLICT);
  });

  // A site's removed address keeps its name while the site's published route file still serves it (issue #293): the
  // refusal has a reason and words of its own, and still names no site and no customer.
  it("refuses a hostname a site removed while its route file still serves it, with the held-name reason, until it is withdrawn", async () => {
    const site = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/managed-sites`, { ...SITE, name: "Hotel Held", domain: "hotel-held.it" }, { "Idempotency-Key": randomUUID() });
    expect(site.status, site.raw).toBe(202);
    const siteId = site.body.data.siteId as string;
    const route = (hostname: string) => ({ hostname, tls: false, httpsRedirect: false, redirectTo: null });
    await h.dbClient.db
      .update(sites)
      .set({ appliedRoutes: [route("hotel-held.it"), route("removed.example.test")] })
      .where(eq(sites.id, siteId));
    const stackId = await draft();
    const res = await add(stackId, appDomain("removed.example.test"));
    expectRefusal(res, 409, "DOMAIN_CONFLICT");
    expect(res.body.error.details).toEqual([{ field: "domains", message: res.body.error.message, reason: "domain_held" }]);
    expect(res.body.error.message).toMatch(/still being withdrawn/);
    expect(res.body.error.message).not.toBe(CONFLICT);
    expect(res.raw).not.toContain(siteId);
    expect(res.raw).not.toContain(h.a.orgId);
    expect(await rows(stackId)).toHaveLength(0);

    await h.dbClient.db
      .update(sites)
      .set({ appliedRoutes: [route("hotel-held.it")] })
      .where(eq(sites.id, siteId));
    expect((await add(stackId, appDomain("removed.example.test"))).status).toBe(201);
  });

  it("refuses a hostname that another organisation's manual certificate covers", async () => {
    const certificateId = `tlc_${randomUUID()}`;
    await h.dbClient.db.insert(tlsCertificates).values({ id: certificateId, organizationId: h.b.orgId, name: "wildcard" });
    await h.dbClient.db.insert(tlsCertificateVersions).values({
      id: `tlv_${randomUUID()}`,
      certificateId,
      organizationId: h.b.orgId,
      versionNumber: 1,
      leafPem: "leaf",
      chainPem: "chain",
      keyCiphertextBase64: "a",
      keyIvBase64: "b",
      keyAuthTagBase64: "c",
      subject: "CN=*.covered.test",
      issuer: "CN=Test CA",
      serialNumber: "01",
      fingerprintSha256: "f".repeat(64),
      notBefore: new Date(Date.now() - 86_400_000),
      notAfter: new Date(Date.now() + 86_400_000 * 90),
      sanDns: ["*.covered.test"],
      keyType: "ec",
      keyBits: 256,
      status: "active",
    });
    const stackId = await draft();
    const res = await add(stackId, appDomain("shop.covered.test"));
    expectRefusal(res, 409, "DOMAIN_CONFLICT");
    expect(res.raw).not.toContain(h.b.orgId);
    expect(await rows(stackId)).toHaveLength(0);
  });

  it("refuses the ninth address", async () => {
    const stackId = await draft();
    for (let i = 1; i <= 8; i += 1) expect((await add(stackId, appDomain(`n${String(i)}.example.test`))).status).toBe(201);
    expectRefusal(await add(stackId, appDomain("n9.example.test")), 400, "VALIDATION_ERROR", {
      field: "domains",
      reason: "STACK_QUOTA_EXCEEDED",
    });
    expect(await rows(stackId)).toHaveLength(8);
  });

  it("removes an address with one audit row and reconciles once; an unknown id is 404", async () => {
    const stackId = await draft();
    const added = await add(stackId, appDomain("gone.example.test"));
    const domainId = added.body.data[0].id as string;
    reconcile.mockClear();
    const res = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${domainId}`);
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data).toEqual([]);
    const [audit] = await audits("app.stack.domain.remove", stackId);
    expect(audit!.details).toMatchObject({ domainId, hostname: "gone.example.test" });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [] });

    expectRefusal(await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${domainId}`), 404, "NOT_FOUND");
    expectRefusal(await h.call(h.a.token, "POST", `${base(h.a, stackId)}/${domainId}/check`), 404, "NOT_FOUND");
    expect(await audits("app.stack.domain.remove", stackId)).toHaveLength(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("checks DNS now at most every 10 seconds", async () => {
    const stackId = await draft();
    const added = await add(stackId, appDomain("check.example.test"));
    const domainId = added.body.data[0].id as string;
    const due = new Date(Date.now() + 3_600_000);
    const setRow = (set: Partial<typeof appStackDomains.$inferInsert>) =>
      h.dbClient.db.update(appStackDomains).set(set).where(eq(appStackDomains.id, domainId));
    await setRow({ dnsAttempts: 3, dnsNextCheckAt: due });
    reconcile.mockClear();
    // The observer records the lookup, as the real one does.
    reconcile.mockImplementationOnce(async () => {
      await setRow({ dnsCheckedAt: new Date() });
    });
    const url = `${base(h.a, stackId)}/${domainId}/check`;
    const first = await h.call(h.a.token, "POST", url);
    expect(first.status, first.raw).toBe(200);
    expect(first.body.data[0].checkedAt).not.toBeNull();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [domainId] });
    const [written] = await rows(stackId);
    expect(written!.dnsAttempts).toBe(0);
    expect(written!.dnsNextCheckAt.getTime()).toBeLessThan(due.getTime());

    await setRow({ dnsAttempts: 3, dnsNextCheckAt: due });
    const second = await h.call(h.a.token, "POST", url);
    expect(second.status, second.raw).toBe(200);
    const [untouched] = await rows(stackId);
    expect(untouched!.dnsAttempts).toBe(3);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(await audits("app.stack.domain.check", stackId)).toHaveLength(0);
  });

  it("checks DNS now when the last check is stamped later than now (#298)", async () => {
    const stackId = await draft();
    const added = await add(stackId, appDomain("ahead.example.test"));
    const domainId = added.body.data[0].id as string;
    await h.dbClient.db
      .update(appStackDomains)
      .set({ dnsAttempts: 3, dnsCheckedAt: new Date(Date.now() + 3_600_000), dnsNextCheckAt: new Date(Date.now() + 7_200_000) })
      .where(eq(appStackDomains.id, domainId));
    reconcile.mockClear();

    const res = await h.call(h.a.token, "POST", `${base(h.a, stackId)}/${domainId}/check`);

    expect(res.status, res.raw).toBe(200);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [domainId] });
    const [written] = await rows(stackId);
    expect(written!.dnsAttempts).toBe(0);
    expect(written!.dnsNextCheckAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  describe("Check now brings a failed certificate's retry forward, as on a site (issue #398)", () => {
    const MIN = 60_000;
    const ago = (min: number) => new Date(Date.now() - min * MIN);
    const ahead = (min: number) => new Date(Date.now() + min * MIN);

    /** An address whose certificate failed: the name was not pointing here, the order was `orderedMin` minutes ago, the next try hours away. */
    async function failed(hostname: string, set: Partial<typeof appStackDomains.$inferInsert> = {}) {
      const stackId = await draft();
      const added = await add(stackId, appDomain(hostname));
      const domainId = added.body.data[0].id as string;
      await h.dbClient.db
        .update(appStackDomains)
        .set({
          status: "active",
          dnsStatus: "ok",
          dnsAttempts: 3,
          certStatus: "failed",
          certProblem: "not_pointing",
          certAttempts: 2,
          certRequestedAt: ago(20),
          certRetryAt: ahead(5 * 60),
          ...set,
        })
        .where(eq(appStackDomains.id, domainId));
      reconcile.mockClear();
      const read = async () => (await rows(stackId))[0]!;
      const check = () => h.call(h.a.token, "POST", `${base(h.a, stackId)}/${domainId}/check`);
      return { stackId, domainId, read, check };
    }

    it("orders the retry now when 15 minutes have passed since the last order, before the pass looks at the row", async () => {
      const { stackId, domainId, read, check } = await failed("retry-now.example.test");
      const before = await read();
      let seen: typeof before | null = null;
      reconcile.mockImplementationOnce(async () => {
        seen = await read();
      });
      const from = Date.now();
      const res = await check();
      const to = Date.now();
      expect(res.status, res.raw).toBe(200);
      const after = await read();
      expect(after.certRetryAt!.getTime()).toBeGreaterThanOrEqual(from);
      expect(after.certRetryAt!.getTime()).toBeLessThanOrEqual(to);
      // Only the time moves: the failure, its problem and the count of failures stay as they were.
      expect(after).toMatchObject({ certStatus: "failed", certProblem: "not_pointing", certAttempts: 2, certRequestedAt: before.certRequestedAt, dnsAttempts: 0 });
      // The pass runs after the write and finds the certificate due and the gap passed: it orders it again (observer unit tests).
      expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [domainId] });
      expect(seen!.certRetryAt).toEqual(after.certRetryAt);
      expect(seen!.certRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
      expect(orderGapPassed(seen!.certRequestedAt, new Date())).toBe(true);
    });

    it("holds the 15-minute gap after an order made 5 minutes ago: the retry time is the end of the gap", async () => {
      const requestedAt = ago(5);
      const { read, check } = await failed("retry-gap.example.test", { certRequestedAt: requestedAt });
      const res = await check();
      expect(res.status, res.raw).toBe(200);
      const after = await read();
      expect(after.certRetryAt).toEqual(new Date(requestedAt.getTime() + MANUAL_CERT_RETRY_GAP_MS));
      expect(after.dnsAttempts).toBe(0);
    });

    it("never brings a retry forward that is already sooner than the end of the gap", async () => {
      const retryAt = ahead(3);
      const { read, check } = await failed("retry-soon.example.test", { certRequestedAt: ago(5), certRetryAt: retryAt });
      expect((await check()).status).toBe(200);
      expect((await read()).certRetryAt).toEqual(retryAt);
    });

    it("leaves a rate-limited failure alone, and still looks the name up", async () => {
      const retryAt = ahead(5 * 60);
      const { stackId, domainId, read, check } = await failed("retry-limited.example.test", { certProblem: "rate_limited", certRetryAt: retryAt });
      expect((await check()).status).toBe(200);
      expect(await read()).toMatchObject({ certRetryAt: retryAt, certProblem: "rate_limited", dnsAttempts: 0 });
      expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [domainId] });
    });

    it("leaves an address whose certificate is not failed alone", async () => {
      const retryAt = ahead(5 * 60);
      const { read, check } = await failed("retry-active.example.test", { certStatus: "active", certProblem: null, certAttempts: 0, certRetryAt: retryAt });
      expect((await check()).status).toBe(200);
      expect((await read()).certRetryAt).toEqual(retryAt);
    });

    it("changes nothing within 10 seconds of the last check", async () => {
      const retryAt = ahead(5 * 60);
      const { read, check } = await failed("retry-recent.example.test", { dnsCheckedAt: new Date(Date.now() - 2_000), certRetryAt: retryAt });
      expect((await check()).status).toBe(200);
      expect(await read()).toMatchObject({ certRetryAt: retryAt, dnsAttempts: 3 });
      expect(reconcile).not.toHaveBeenCalled();
    });

    it("keeps its own retry time when the certificate changed between the read and the write", async () => {
      const retryAt = ahead(5 * 60);
      const { read, check } = await failed("retry-race.example.test", { certRetryAt: retryAt });
      // The first write of the check (the DNS reset) is what the observer's own transition lands with: the certificate is
      // `requested` by the time the retry time is written, and that write is guarded on the `failed` state the check read.
      await h.dbClient.db.execute(
        sql.raw(`CREATE OR REPLACE FUNCTION hp_test_398_race() RETURNS trigger AS $$
          BEGIN IF NEW.dns_attempts = 0 AND OLD.dns_attempts <> 0 THEN NEW.cert_status := 'requested'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
      );
      await h.dbClient.db.execute(
        sql.raw("CREATE TRIGGER hp_test_398_race BEFORE UPDATE ON app_stack_domains FOR EACH ROW EXECUTE FUNCTION hp_test_398_race()"),
      );
      try {
        expect((await check()).status).toBe(200);
      } finally {
        await h.dbClient.db.execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_398_race ON app_stack_domains"));
      }
      const after = await read();
      expect(after.certStatus).toBe("requested");
      expect(after.certRetryAt).toEqual(retryAt);
    });
  });

  it("answers the write even when the reconcile fails", async () => {
    const stackId = await draft();
    reconcile.mockRejectedValueOnce(new Error("dns down"));
    const res = await add(stackId, appDomain("best.example.test"));
    expect(res.status, res.raw).toBe(201);
    expect(await rows(stackId)).toHaveLength(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  describe("a pass of the observer that is still running does not hold the answer (issue #235)", () => {
    const OFF = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };

    /**
     * The observer is behind a slow executor: its pass for this application does not end. The request must not follow it
     * for ever: when the wait is over it answers with the addresses as stored. The pass is still the one the write asked for.
     */
    async function whileBusy(act: () => Promise<Reply>): Promise<{ res: Reply; end: () => void }> {
      const wait = driveAnswerWait();
      let end: () => void = () => undefined;
      reconcile.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            end = resolve;
          }),
      );
      try {
        const request = act();
        await vi.waitFor(() => expect(wait.timers, "the request arms no wait: it follows the pass").toHaveLength(1));
        expect(reconcile).toHaveBeenCalledTimes(1);
        wait.elapse();
        return { res: await request, end: () => end() };
      } catch (err) {
        end();
        throw err;
      } finally {
        wait.restore();
      }
    }

    it("the wait ends before the web tier gives up", () => {
      // `timeoutMs ?? 8000` in apps/web/src/lib/upstream.ts: the BFF routes of the addresses pass no bound of their own.
      expect(APP_STACK_ANSWER_WAIT_MS).toBeLessThan(8_000);
    });

    it("an added address is answered as stored, and the pass is the one the add asked for", async () => {
      const stackId = await draft();
      const { res, end } = await whileBusy(() => add(stackId, appDomain("busy-add.example.test")));
      try {
        expect(res.status, res.raw).toBe(201);
        expect(res.body.data).toEqual([expect.objectContaining({ hostname: "busy-add.example.test", status: "pending", certificateStatus: "none" })]);
        const [row] = await rows(stackId);
        expect(res.body.data[0].id).toBe(row!.id);
        expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [row!.id] });
      } finally {
        end();
      }
    }, 30_000);

    it("a changed address is answered as stored, and the pass is the one the change asked for", async () => {
      const stackId = await draft();
      const added = await add(stackId, appDomain("busy-change.example.test"));
      const domainId = added.body.data[0].id as string;
      reconcile.mockClear();
      const { res, end } = await whileBusy(() =>
        h.call(h.a.token, "PATCH", `${base(h.a, stackId)}/${domainId}`, { ...OFF, compression: true }),
      );
      try {
        expect(res.status, res.raw).toBe(200);
        expect(res.body.data).toEqual([expect.objectContaining({ id: domainId, hostname: "busy-change.example.test", compression: true })]);
        expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [], optionsChanged: true });
      } finally {
        end();
      }
    }, 30_000);

    it("a removed address is answered as stored, and the pass is the one the removal asked for", async () => {
      const stackId = await draft();
      const added = await add(stackId, appDomain("busy-remove.example.test"));
      const domainId = added.body.data[0].id as string;
      reconcile.mockClear();
      const { res, end } = await whileBusy(() => h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${domainId}`));
      try {
        expect(res.status, res.raw).toBe(200);
        expect(res.body.data).toEqual([]);
        expect(await rows(stackId)).toHaveLength(0);
        expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [] });
      } finally {
        end();
      }
    }, 30_000);

    it("a check is answered as stored, and the pass is the one the check asked for", async () => {
      const stackId = await draft();
      const added = await add(stackId, appDomain("busy-check.example.test"));
      const domainId = added.body.data[0].id as string;
      reconcile.mockClear();
      const { res, end } = await whileBusy(() => h.call(h.a.token, "POST", `${base(h.a, stackId)}/${domainId}/check`));
      try {
        expect(res.status, res.raw).toBe(200);
        expect(res.body.data).toEqual([expect.objectContaining({ id: domainId, hostname: "busy-check.example.test" })]);
        expect(reconcile).toHaveBeenCalledWith(h.a.orgId, stackId, expect.any(Date), { forceDnsIds: [domainId] });
      } finally {
        end();
      }
    }, 30_000);

    it("a pass that fails after the answer raises nothing", async () => {
      const stackId = await draft();
      const raised: unknown[] = [];
      const onRaised = (reason: unknown) => raised.push(reason);
      process.on("unhandledRejection", onRaised);
      const wait = driveAnswerWait();
      let fail: (reason: Error) => void = () => undefined;
      reconcile.mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject;
          }),
      );
      try {
        const request = add(stackId, appDomain("busy-fail.example.test"));
        await vi.waitFor(() => expect(wait.timers, "the request arms no wait: it follows the pass").toHaveLength(1));
        wait.elapse();
        expect((await request).status).toBe(201);
        fail(new Error("the executor does not answer"));
        await new Promise((resolve) => setImmediate(resolve));
        expect(raised).toEqual([]);
        expect(await rows(stackId)).toHaveLength(1);
      } finally {
        fail(new Error("the executor does not answer"));
        wait.restore();
        process.off("unhandledRejection", onRaised);
      }
    }, 30_000);

    it("the wait leaves no timer behind when the pass ends first", async () => {
      const stackId = await draft();
      const wait = driveAnswerWait();
      try {
        const added = await add(stackId, appDomain("quick.example.test"));
        expect(added.status, added.raw).toBe(201);
        const gone = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${added.body.data[0].id as string}`);
        expect(gone.status, gone.raw).toBe(200);
        expect(wait.timers, "each request arms one wait").toHaveLength(2);
        for (const timer of wait.timers) {
          expect(timer.cleared).toBe(true);
          expect(timer.unref).toBe(true);
        }
      } finally {
        wait.restore();
      }
    }, 30_000);
  });

  describe("the primary address (ADR-0037 R14)", () => {
    const OFF = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };
    const patch = (stackId: string, domainId: string, body: Json, c: HarnessCustomer = h.a) =>
      h.call(c.token, "PATCH", `${base(c, stackId)}/${domainId}`, body);
    const primaries = (res: Reply) => (res.body.data as Json[]).filter((d) => d.isPrimary === true).map((d) => d.hostname);
    const idOf = (res: Reply, hostname: string) => (res.body.data as Json[]).find((d) => d.hostname === hostname)!.id as string;

    it("the first address is the primary; a later one is not; the list and the rows agree", async () => {
      const stackId = await draft();
      const first = await add(stackId, appDomain("first.example.test"));
      expect(first.status, first.raw).toBe(201);
      expect(primaries(first)).toEqual(["first.example.test"]);
      const second = await add(stackId, appDomain("second.example.test"));
      expect(primaries(second)).toEqual(["first.example.test"]);
      const listed = await h.call(h.a.token, "GET", base(h.a, stackId));
      expect(primaries(listed)).toEqual(["first.example.test"]);
      expect((await rows(stackId)).filter((r) => r.isPrimary).map((r) => r.hostname)).toEqual(["first.example.test"]);
    });

    it("a customer chooses the primary with the options of the address as they are, and the choice is audited", async () => {
      const stackId = await draft();
      await add(stackId, appDomain("one.example.test"));
      const added = await add(stackId, appDomain("two.example.test"));
      const twoId = idOf(added, "two.example.test");
      const res = await patch(stackId, twoId, { ...OFF, compression: true, primary: true });
      expect(res.status, res.raw).toBe(200);
      expect(primaries(res)).toEqual(["two.example.test"]);
      expect((res.body.data as Json[]).find((d) => d.id === twoId)).toMatchObject({ compression: true, isPrimary: true });
      expect((await rows(stackId)).filter((r) => r.isPrimary).map((r) => r.hostname)).toEqual(["two.example.test"]);
      const updates = await audits("app.stack.domain.update", stackId);
      expect(updates.at(-1)!.details).toMatchObject({ domainId: twoId, primary: true });
      // Saving the options of the other address without the choice changes nothing about who is primary.
      const oneId = idOf(res, "one.example.test");
      expect(primaries(await patch(stackId, oneId, { ...OFF, compression: true }))).toEqual(["two.example.test"]);
    });

    it("the primary cannot redirect, and a redirecting address cannot be chosen, whatever the order of the checks", async () => {
      const stackId = await draft();
      const one = await add(stackId, appDomain("keep.example.test"));
      const keepId = idOf(one, "keep.example.test");
      const other = await add(stackId, appDomain("other.example.test"));
      const otherId = idOf(other, "other.example.test");
      const before = await h.counts();
      // The primary redirecting away is refused with its own reason, on the field of the form.
      expectRefusal(await patch(stackId, keepId, { ...OFF, redirectToDomainId: otherId }), 400, "VALIDATION_ERROR", {
        field: "redirectToDomainId",
        reason: "primary_redirect",
      });
      // The same request that chooses the primary and redirects is refused before it reaches the service.
      expect((await patch(stackId, otherId, { ...OFF, redirectToDomainId: keepId, primary: true })).status).toBe(400);
      expect(await h.counts()).toEqual(before);
      // A redirecting address cannot be chosen: it must first stop redirecting.
      expect((await patch(stackId, otherId, { ...OFF, redirectToDomainId: keepId })).status).toBe(200);
      expectRefusal(await patch(stackId, otherId, { ...OFF, redirectToDomainId: keepId, primary: true }), 400, "VALIDATION_ERROR");
      expect(primaries(await h.call(h.a.token, "GET", base(h.a, stackId)))).toEqual(["keep.example.test"]);
      // Choosing it in the same request that clears its redirect is what the form sends, and it is accepted.
      const chosen = await patch(stackId, otherId, { ...OFF, primary: true });
      expect(chosen.status, chosen.raw).toBe(200);
      expect(primaries(chosen)).toEqual(["other.example.test"]);
      expect((chosen.body.data as Json[]).find((d) => d.id === otherId)).toMatchObject({ redirectToDomainId: null, isPrimary: true });
    });

    it("removing the primary promotes the oldest address left; removing the last one leaves none", async () => {
      const stackId = await draft();
      const first = await add(stackId, appDomain("a1.example.test"));
      await add(stackId, appDomain("a2.example.test"));
      const third = await add(stackId, appDomain("a3.example.test"));
      const removed = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${idOf(first, "a1.example.test")}`);
      expect(removed.status, removed.raw).toBe(200);
      expect(primaries(removed)).toEqual(["a2.example.test"]);
      const chosen = await patch(stackId, idOf(third, "a3.example.test"), { ...OFF, primary: true });
      expect(primaries(chosen)).toEqual(["a3.example.test"]);
      const left = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${idOf(chosen, "a3.example.test")}`);
      expect(primaries(left)).toEqual(["a2.example.test"]);
      const none = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${idOf(left, "a2.example.test")}`);
      expect(none.body.data).toEqual([]);
      expect((await rows(stackId)).filter((r) => r.isPrimary)).toEqual([]);
    });

    it("an application of another organisation is not reached, and an address of another application is not chosen", async () => {
      const stackId = await draft();
      const sibling = await draft();
      const mine = await add(stackId, appDomain("own-primary.example.test"));
      const theirs = await add(sibling, appDomain("sibling-primary.example.test"));
      expectRefusal(await patch(stackId, idOf(theirs, "sibling-primary.example.test"), { ...OFF, primary: true }), 404, "NOT_FOUND");
      expectRefusal(await patch(stackId, idOf(mine, "own-primary.example.test"), { ...OFF, primary: true }, h.b), 404, "NOT_FOUND");
      expect(primaries(await h.call(h.a.token, "GET", base(h.a, sibling)))).toEqual(["sibling-primary.example.test"]);
    });
  });

  // ADR-0036 8.13, ADR-0037 R14: a template that reads the address of the application (HP_APP_URL, HP_APP_HOST) is given
  // the primary address, and a change of the primary address is a new revision queued with it, in the same transaction.
  describe("the primary address reaches the template that reads it", () => {
    const DIGEST = `sha256:${"a".repeat(64)}`;
    const ADDRESS_SOURCE = `x-hp-stack:
  schemaVersion: 2
  name: Address Reader
  category: productivity
  description: One component that reads the address of the application.
services:
  app:
    image: registry.example.invalid/demo/app:1.2.3@${DIGEST}
    environment:
      - name: SITE_URL
        value: "\${HP_APP_URL}"
      - name: SITE_HOST
        value: "\${HP_APP_HOST}"
    expose:
      - 8080
    healthcheck:
      kind: tcp
      port: 8080
      intervalSeconds: 15
      timeoutSeconds: 3
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
x-hp-ingress:
  - service: app
    port: 8080
    protocol: http
`;
    const OFF = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };
    let reader: { templateId: string; versionId: string };

    beforeAll(async () => {
      reader = await h.publish(ADDRESS_SOURCE, `address-reader-${randomUUID().slice(0, 8)}`);
    }, 60_000);

    const opsOf = (stackId: string) =>
      h.dbClient.db.select().from(operations).where(eq(operations.resourceId, stackId)).orderBy(operations.submittedAt);
    const revisionsOf = (stackId: string) =>
      h.dbClient.db.select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId)).orderBy(appStackRevisions.revisionNumber);
    const stackOf = async (stackId: string) => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
    /** Runs the queued work until no operation of the stack is open. */
    async function settle(stackId: string): Promise<void> {
      const worker = h.app.nestApp.get(OutboxWorkerService);
      for (let round = 0; round < 12; round += 1) {
        await worker.processPendingOnce();
        if ((await opsOf(stackId)).every((o) => !["queued", "running", "processing"].includes(o.status))) return;
      }
      throw new Error("the operations never settled");
    }
    /** Installs and runs the application, with no address. */
    async function running(versionId = reader.versionId): Promise<string> {
      const created = await createStack(h.a, versionId, true);
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId as string;
      await settle(stackId);
      expect((await stackOf(stackId)).status).toBe("running");
      return stackId;
    }
    /** What the container was started with. */
    const siteEnv = (stackId: string, key = "app") =>
      (h.sim.appStacks.getAppStackSnapshot(stackId)!.containers[key]!.payload as unknown as { Env: readonly string[] }).Env.filter((e) => e.startsWith("SITE_")).sort();
    const planEnv = (revision: { plan: unknown }) =>
      ((revision.plan as Json).components as Json[]).find((c) => c.key === "app")!.environment as { name: string; value: string }[];
    const patch = (stackId: string, domainId: string, body: Json) => h.call(h.a.token, "PATCH", `${base(h.a, stackId)}/${domainId}`, body);
    const idOf = (res: Reply, hostname: string) => (res.body.data as Json[]).find((d) => d.hostname === hostname)!.id as string;
    /** The deploys the customer's change queued (not the install, not the observer's route refreshes). */
    const queuedByAddress = async (stackId: string) =>
      (await opsOf(stackId)).filter((o) => o.kind === "stack.deploy" && o.requestedByUserId !== null).slice(1);
    const refreshes = async (stackId: string) => (await opsOf(stackId)).filter((o) => (o.idempotencyKey ?? "").startsWith("sys_routes_"));

    it("a running application starts with no address, and the first address queues one deploy of a revision that carries it", async () => {
      const stackId = await running();
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=", "SITE_URL="]);
      const before = await revisionsOf(stackId);
      expect(before).toHaveLength(1);

      const res = await add(stackId, appDomain("first.reader.test"));
      expect(res.status, res.raw).toBe(201);
      const revisions = await revisionsOf(stackId);
      expect(revisions.map((r) => r.revisionNumber)).toEqual([1, 2]);
      expect(revisions[1]!.templateVersionId).toBe(reader.versionId);
      expect(planEnv(revisions[1]!)).toEqual([
        { name: "SITE_HOST", value: "first.reader.test" },
        { name: "SITE_URL", value: "https://first.reader.test" },
      ]);
      const queued = await queuedByAddress(stackId);
      expect(queued).toHaveLength(1);
      expect(queued[0]!.requestedByUserId).toBe(h.a.userId);
      expect(queued[0]!.idempotencyKey).not.toMatch(/^sys_routes_/);
      expect(await refreshes(stackId)).toHaveLength(0);
      const row = await stackOf(stackId);
      expect([row.status, row.desiredRevisionId]).toEqual(["updating", revisions[1]!.id]);
      const [audit] = (await audits("app.stack.deploy", stackId)).filter((a) => (a.details as Json).trigger === "address");
      expect(audit!.details).toMatchObject({ revisionId: revisions[1]!.id, templateVersionId: reader.versionId, trigger: "address" });

      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=first.reader.test", "SITE_URL=https://first.reader.test"]);
      expect((await stackOf(stackId)).appliedRevisionId).toBe(revisions[1]!.id);
    });

    it("a second address changes nothing the template reads; choosing it as the primary does, once; and so does removing the primary", async () => {
      const stackId = await running();
      await add(stackId, appDomain("one.reader.test"));
      await settle(stackId);
      const second = await add(stackId, appDomain("two.reader.test"));
      expect(second.status, second.raw).toBe(201);
      expect(await revisionsOf(stackId)).toHaveLength(2);
      expect(await queuedByAddress(stackId)).toHaveLength(1);
      await settle(stackId);

      const chosen = await patch(stackId, idOf(second, "two.reader.test"), { ...OFF, primary: true });
      expect(chosen.status, chosen.raw).toBe(200);
      expect(chosen.body.applies).toBe("shortly");
      const afterChoice = await revisionsOf(stackId);
      expect(afterChoice).toHaveLength(3);
      expect(planEnv(afterChoice[2]!)).toContainEqual({ name: "SITE_URL", value: "https://two.reader.test" });
      expect(await queuedByAddress(stackId)).toHaveLength(2);
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=two.reader.test", "SITE_URL=https://two.reader.test"]);

      // Saving the options of the primary again chooses nothing new: no revision.
      expect((await patch(stackId, idOf(second, "two.reader.test"), { ...OFF, compression: true, primary: true })).status).toBe(200);
      expect(await revisionsOf(stackId)).toHaveLength(3);
      await settle(stackId);

      const removed = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${idOf(second, "two.reader.test")}`);
      expect(removed.status, removed.raw).toBe(200);
      const afterRemoval = await revisionsOf(stackId);
      expect(afterRemoval).toHaveLength(4);
      expect(planEnv(afterRemoval[3]!)).toContainEqual({ name: "SITE_URL", value: "https://one.reader.test" });
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=one.reader.test", "SITE_URL=https://one.reader.test"]);
    });

    it("removing the last address leaves both values empty", async () => {
      const stackId = await running();
      const added = await add(stackId, appDomain("only.reader.test"));
      await settle(stackId);
      const removed = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${idOf(added, "only.reader.test")}`);
      expect(removed.status, removed.raw).toBe(200);
      const revisions = await revisionsOf(stackId);
      expect(revisions).toHaveLength(3);
      expect(planEnv(revisions[2]!)).toEqual([
        { name: "SITE_HOST", value: "" },
        { name: "SITE_URL", value: "" },
      ]);
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=", "SITE_URL="]);
    });

    it("an application another operation holds refuses the change with the try-again answer, and writes nothing", async () => {
      const created = await createStack(h.a, reader.versionId, true);
      const stackId = created.body.data.stackId as string;
      const before = await h.counts();
      const res = await add(stackId, appDomain("busy.reader.test"));
      expectRefusal(res, 409, "RESOURCE_LOCKED");
      expect(res.body.error.retryable).toBe(true);
      expect(await h.counts()).toEqual(before);
      expect(await rows(stackId)).toHaveLength(0);
      await settle(stackId);
      expect((await add(stackId, appDomain("busy.reader.test"))).status).toBe(201);
    });

    it("a stopped application refuses the change too, rather than start it or leave the address and the value apart", async () => {
      const stackId = await running();
      expect((await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/stop`, {}, { "Idempotency-Key": randomUUID() })).status).toBe(202);
      await settle(stackId);
      expect((await stackOf(stackId)).status).toBe("stopped");
      const before = await h.counts();
      expectRefusal(await add(stackId, appDomain("stopped.reader.test")), 409, "RESOURCE_LOCKED", { field: "status", reason: "stopped" });
      expect(await h.counts()).toEqual(before);
      expect(await rows(stackId)).toHaveLength(0);
    });

    // A template that reads its address and was installed without one exits on the empty URL and settles failed: the address
    // is what repairs it, so the change is taken and its deploy queued, as for a running one.
    it.each(["failed", "unknown"] as const)("a %s application with nothing in progress takes its first address, and the deploy that carries it is queued", async (status) => {
      const stackId = await running();
      await h.dbClient.db.update(appStacks).set({ status }).where(eq(appStacks.id, stackId));
      const before = await revisionsOf(stackId);

      const res = await add(stackId, appDomain(`${status}.reader.test`));
      expect(res.status, res.raw).toBe(201);
      const revisions = await revisionsOf(stackId);
      expect(revisions.map((r) => r.revisionNumber)).toEqual([1, 2]);
      expect(before).toHaveLength(1);
      expect(planEnv(revisions[1]!)).toEqual([
        { name: "SITE_HOST", value: `${status}.reader.test` },
        { name: "SITE_URL", value: `https://${status}.reader.test` },
      ]);
      const queued = await queuedByAddress(stackId);
      expect(queued).toHaveLength(1);
      expect(queued[0]!.requestedByUserId).toBe(h.a.userId);
      expect(await refreshes(stackId)).toHaveLength(0);
      expect((await stackOf(stackId)).desiredRevisionId).toBe(revisions[1]!.id);

      await settle(stackId);
      expect(siteEnv(stackId)).toEqual([`SITE_HOST=${status}.reader.test`, `SITE_URL=https://${status}.reader.test`]);
    });

    it.each(["failed", "unknown"] as const)("a %s application whose last action was a stop refuses the change and queues nothing: the deploy would start it", async (status) => {
      const stackId = await running();
      expect((await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/stop`, {}, { "Idempotency-Key": randomUUID() })).status).toBe(202);
      await settle(stackId);
      // a stop that failed, or whose answer was lost, leaves the application failed or unknown with the stop as its last action
      await h.dbClient.db.update(appStacks).set({ status }).where(eq(appStacks.id, stackId));
      const before = await h.counts();
      const revisions = await revisionsOf(stackId);

      expectRefusal(await add(stackId, appDomain(`stopped-${status}.reader.test`)), 409, "RESOURCE_LOCKED", { field: "status", reason: status });
      expect(await h.counts()).toEqual(before);
      expect(await revisionsOf(stackId)).toEqual(revisions);
      expect(await queuedByAddress(stackId)).toHaveLength(0);
    });

    // The platform prunes the backups every night and a customer downloads one: neither touches the containers or the routes
    // (ADR-0038), so a finished one is not the last action. After a stop that failed it would hide the stop, and the deploy
    // that carries the address would start what the customer stopped.
    async function stoppedThen(status: "failed" | "unknown", kind: "stack.prune" | "stack.download", ending: "succeeded" | "failed" | "cancelled" | "unknown") {
      const stackId = await running();
      expect((await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/stop`, {}, { "Idempotency-Key": randomUUID() })).status).toBe(202);
      await settle(stackId);
      await h.dbClient.db.update(appStacks).set({ status }).where(eq(appStacks.id, stackId));
      const [stop] = await opsOf(stackId).then((ops) => ops.filter((o) => o.kind === "stack.stop"));
      await h.dbClient.db.insert(operations).values({
        id: `op_${kind.replace(".", "_")}_${randomUUID().slice(0, 8)}`,
        organizationId: h.a.orgId,
        kind,
        status: ending,
        resourceType: "stack",
        resourceId: stackId,
        lockKey: `stack:${stackId}`,
        submittedAt: new Date(stop!.submittedAt.getTime() + 60_000),
        completedAt: ending === "unknown" ? null : new Date(stop!.submittedAt.getTime() + 61_000),
      });
      return stackId;
    }

    it.each([
      ["stack.prune", "succeeded"],
      ["stack.prune", "failed"],
      ["stack.download", "succeeded"],
      ["stack.download", "cancelled"],
    ] as const)("a finished %s (%s) after a stop that did not finish does not hide the stop: the change is refused as after a stop", async (kind, ending) => {
      const stackId = await stoppedThen("failed", kind, ending);
      const before = await h.counts();
      const revisions = await revisionsOf(stackId);

      expectRefusal(await add(stackId, appDomain(`after-${kind.slice(6)}-${ending}.reader.test`)), 409, "RESOURCE_LOCKED", { field: "status", reason: "failed" });
      expect(await h.counts()).toEqual(before);
      expect(await revisionsOf(stackId)).toEqual(revisions);
      expect(await queuedByAddress(stackId)).toHaveLength(0);
    });

    it.each(["stack.prune", "stack.download"] as const)("a %s still open stays an action in progress: the change is refused, with the try-again answer", async (kind) => {
      const stackId = await stoppedThen("failed", kind, "unknown");
      const before = await h.counts();

      const res = await add(stackId, appDomain(`open-${kind}.reader.test`));
      expectRefusal(res, 409, "RESOURCE_LOCKED", { field: "status", reason: "operation_running" });
      expect(res.body.error.retryable).toBe(true);
      expect(await h.counts()).toEqual(before);
    });

    it("a failed application another operation holds refuses the change, and a stopped one still does", async () => {
      const stackId = await running();
      await h.dbClient.db.update(appStacks).set({ status: "failed" }).where(eq(appStacks.id, stackId));
      const open = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/deploy`, {}, { "Idempotency-Key": randomUUID() });
      expect(open.status, open.raw).toBe(202);
      const before = await h.counts();
      const held = await add(stackId, appDomain("held.reader.test"));
      expectRefusal(held, 409, "RESOURCE_LOCKED", { field: "status", reason: "operation_running" });
      expect(await h.counts()).toEqual(before);
      await settle(stackId);

      const stopped = await running();
      expect((await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stopped}/stop`, {}, { "Idempotency-Key": randomUUID() })).status).toBe(202);
      await settle(stopped);
      expectRefusal(await add(stopped, appDomain("still-stopped.reader.test")), 409, "RESOURCE_LOCKED", { field: "status", reason: "stopped" });
    });

    it("an application that was never installed takes an address and queues nothing: its first deploy reads it", async () => {
      const res = await createStack(h.a, reader.versionId, false);
      const stackId = res.body.data.stackId as string;
      expect((await add(stackId, appDomain("draft.reader.test"))).status).toBe(201);
      expect(await revisionsOf(stackId)).toHaveLength(0);
      expect(await opsOf(stackId)).toHaveLength(0);
    });

    // The ordinary paths read the primary address as it is now: the install, the first deploy of a draft, an upgrade, and a
    // deploy that follows a way back (ADR-0036 section 8.13).
    const stackPath = (stackId: string, verb: string) => `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/${verb}`;
    const queue = (stackId: string, verb: "deploy" | "upgrade" | "rollback", body: Json) =>
      h.call(h.a.token, "POST", stackPath(stackId, verb), body, { "Idempotency-Key": randomUUID() });
    const planOf = (stackId: string, body: Json) => h.call(h.a.token, "POST", stackPath(stackId, "plan"), body);

    it("an application installed with an address is started with it, with no later deploy", async () => {
      const created = await h.call(
        h.a.token,
        "POST",
        `/v1/organizations/${h.a.orgId}/app-stacks`,
        { templateVersionId: reader.versionId, name: `app-${randomUUID().slice(0, 8)}`, deploy: true, domains: [appDomain("install.reader.test")] },
        { "Idempotency-Key": randomUUID() },
      );
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId as string;
      expect(planEnv((await revisionsOf(stackId))[0]!)).toEqual([
        { name: "SITE_HOST", value: "install.reader.test" },
        { name: "SITE_URL", value: "https://install.reader.test" },
      ]);
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=install.reader.test", "SITE_URL=https://install.reader.test"]);
      expect(await revisionsOf(stackId)).toHaveLength(1);
    });

    it("a draft that was given an address deploys with it, and the plan shown before says the same", async () => {
      const stackId = (await createStack(h.a, reader.versionId, false)).body.data.stackId as string;
      expect((await add(stackId, appDomain("draft-first.reader.test"))).status).toBe(201);
      const shown = await planOf(stackId, {});
      expect(shown.status, shown.raw).toBe(200);
      const queued = await queue(stackId, "deploy", {});
      expect(queued.status, queued.raw).toBe(202);
      const revisions = await revisionsOf(stackId);
      expect(revisions).toHaveLength(1);
      expect(revisions[0]!.planHash).toBe(shown.body.data.planHash);
      expect(planEnv(revisions[0]!)).toContainEqual({ name: "SITE_URL", value: "https://draft-first.reader.test" });
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=draft-first.reader.test", "SITE_URL=https://draft-first.reader.test"]);
    });

    // Issue #366: an address given to an application never installed queues nothing and holds nothing, and a change of the
    // primary address of an installed one is a deploy that has finished by the time a slow request is queued. A request
    // that read the address a moment before it is refused at the lock of the stack row, as a review out of date is.
    /** Commits `change` after the next write transaction is asked for, which is after the request has read the address. */
    const raceWith = (change: () => Promise<void>) => {
      const transaction = h.dbClient.db.transaction.bind(h.dbClient.db) as (...args: unknown[]) => Promise<unknown>;
      return vi.spyOn(h.dbClient.db, "transaction").mockImplementationOnce(((...args: unknown[]) => change().then(() => transaction(...args))) as never);
    };
    const outOfDate = { field: "planHash", reason: "plan_changed" };

    it("a draft deployed while it is given its first address is refused, queues nothing, and the next try installs with it", async () => {
      const stackId = (await createStack(h.a, reader.versionId, false)).body.data.stackId as string;
      const race = raceWith(async () => void expect((await add(stackId, appDomain("race.reader.test"))).status).toBe(201));
      const stale = await queue(stackId, "deploy", {});
      race.mockRestore();
      expectRefusal(stale, 400, "VALIDATION_ERROR", outOfDate);
      expect(await revisionsOf(stackId)).toHaveLength(0);
      expect(await opsOf(stackId)).toHaveLength(0);
      expect((await stackOf(stackId)).status).toBe("draft");

      const queued = await queue(stackId, "deploy", {});
      expect(queued.status, queued.raw).toBe(202);
      expect(planEnv((await revisionsOf(stackId))[0]!)).toContainEqual({ name: "SITE_URL", value: "https://race.reader.test" });
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=race.reader.test", "SITE_URL=https://race.reader.test"]);
    });

    it("an upgrade read before the application was given an address is refused, though the deploy of that address has finished", async () => {
      const own = await h.publish(ADDRESS_SOURCE, `address-race-up-${randomUUID().slice(0, 8)}`);
      const stackId = await running(own.versionId);
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${own.templateId}/versions`, {
        source: ADDRESS_SOURCE.replace("memory: 256M", "memory: 320M"),
        makeDefault: true,
      });
      expect(added.status, added.raw).toBe(201);
      const body = { templateVersionId: added.body.data.versionId as string };
      const shown = await planOf(stackId, body);
      expect(shown.status, shown.raw).toBe(200);
      const race = raceWith(async () => {
        expect((await add(stackId, appDomain("race-up.reader.test"))).status).toBe(201);
        await settle(stackId);
      });
      const stale = await queue(stackId, "upgrade", { ...body, planHash: shown.body.data.planHash });
      race.mockRestore();
      expectRefusal(stale, 400, "VALIDATION_ERROR", outOfDate);
      // The install and the deploy of the address, and no upgrade that would run with no address.
      expect((await revisionsOf(stackId)).map((r) => r.templateVersionId)).toEqual([own.versionId, own.versionId]);
      expect((await stackOf(stackId)).templateVersionId).toBe(own.versionId);

      const again = await planOf(stackId, body);
      expect((await queue(stackId, "upgrade", { ...body, planHash: again.body.data.planHash })).status).toBe(202);
      const revisions = await revisionsOf(stackId);
      expect(planEnv(revisions[2]!)).toContainEqual({ name: "SITE_URL", value: "https://race-up.reader.test" });
    });

    it("a way back read before the primary address was chosen again is refused, and the next one installs the address of today", async () => {
      const stackId = await running();
      await add(stackId, appDomain("one.race.test"));
      await settle(stackId);
      const [first] = await revisionsOf(stackId);
      const shown = await planOf(stackId, { revisionId: first!.id });
      expect(shown.status, shown.raw).toBe(200);
      const race = raceWith(async () => {
        const second = await add(stackId, appDomain("two.race.test"));
        await settle(stackId);
        expect((await patch(stackId, idOf(second, "two.race.test"), { ...OFF, primary: true })).status).toBe(200);
        await settle(stackId);
      });
      const stale = await queue(stackId, "rollback", { revisionId: first!.id, planHash: shown.body.data.planHash });
      race.mockRestore();
      expectRefusal(stale, 400, "VALIDATION_ERROR", outOfDate);
      expect(await revisionsOf(stackId)).toHaveLength(3);

      const again = await planOf(stackId, { revisionId: first!.id });
      expect((await queue(stackId, "rollback", { revisionId: first!.id, planHash: again.body.data.planHash })).status).toBe(202);
      const revisions = await revisionsOf(stackId);
      expect(revisions).toHaveLength(4);
      expect(planEnv(revisions[3]!)).toContainEqual({ name: "SITE_URL", value: "https://two.race.test" });
    });

    // A plan that does not hold the address does not depend on it: a change of the primary address does not refuse it.
    const QUIET_SOURCE = ADDRESS_SOURCE.replace('value: "${HP_APP_URL}"', 'value: "fixed-url"').replace('value: "${HP_APP_HOST}"', 'value: "fixed-host"');

    it("a draft of a template that does not read the address installs while it is given its first address", async () => {
      expect(QUIET_SOURCE).not.toContain("HP_APP_");
      const quiet = await h.publish(QUIET_SOURCE, `address-quiet-${randomUUID().slice(0, 8)}`);
      const stackId = (await createStack(h.a, quiet.versionId, false)).body.data.stackId as string;
      const race = raceWith(async () => void expect((await add(stackId, appDomain("quiet.reader.test"))).status).toBe(201));
      const queued = await queue(stackId, "deploy", {});
      race.mockRestore();
      expect(queued.status, queued.raw).toBe(202);
      expect(await revisionsOf(stackId)).toHaveLength(1);
      expect(await opsOf(stackId)).toHaveLength(1);
    });

    it("an upgrade of a template that does not read the address is queued while the application is given an address", async () => {
      const quiet = await h.publish(QUIET_SOURCE, `address-quiet-up-${randomUUID().slice(0, 8)}`);
      const stackId = await running(quiet.versionId);
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${quiet.templateId}/versions`, {
        source: QUIET_SOURCE.replace("memory: 256M", "memory: 320M"),
        makeDefault: true,
      });
      expect(added.status, added.raw).toBe(201);
      const body = { templateVersionId: added.body.data.versionId as string };
      const shown = await planOf(stackId, body);
      expect(shown.status, shown.raw).toBe(200);
      const race = raceWith(async () => {
        expect((await add(stackId, appDomain("quiet-up.reader.test"))).status).toBe(201);
        await settle(stackId);
      });
      const queued = await queue(stackId, "upgrade", { ...body, planHash: shown.body.data.planHash });
      race.mockRestore();
      expect(queued.status, queued.raw).toBe(202);
      expect((await revisionsOf(stackId)).map((r) => r.templateVersionId)).toEqual([quiet.versionId, body.templateVersionId]);
    });

    it("an upgrade carries the primary address into the new version", async () => {
      const own = await h.publish(ADDRESS_SOURCE, `address-up-${randomUUID().slice(0, 8)}`);
      const stackId = await running(own.versionId);
      expect((await add(stackId, appDomain("up.reader.test"))).status).toBe(201);
      await settle(stackId);
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${own.templateId}/versions`, {
        source: ADDRESS_SOURCE.replace("memory: 256M", "memory: 320M"),
        makeDefault: true,
      });
      expect(added.status, added.raw).toBe(201);
      const body = { templateVersionId: added.body.data.versionId as string };
      const shown = await planOf(stackId, body);
      expect(shown.status, shown.raw).toBe(200);
      const up = await queue(stackId, "upgrade", { ...body, planHash: shown.body.data.planHash });
      expect(up.status, up.raw).toBe(202);
      const revisions = await revisionsOf(stackId);
      expect(revisions.map((r) => r.templateVersionId)).toEqual([own.versionId, own.versionId, body.templateVersionId]);
      expect(planEnv(revisions[2]!)).toContainEqual({ name: "SITE_URL", value: "https://up.reader.test" });
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=up.reader.test", "SITE_URL=https://up.reader.test"]);
    });

    it("a way back installs the current primary address, even when the template is out of the catalog", async () => {
      const own = await h.publish(ADDRESS_SOURCE, `address-back-${randomUUID().slice(0, 8)}`);
      const stackId = await running(own.versionId);
      expect((await add(stackId, appDomain("back.reader.test"))).status).toBe(201);
      await settle(stackId);
      const [first] = await revisionsOf(stackId);
      // The first revision was compiled before the application had an address.
      expect(planEnv(first!)).toEqual([
        { name: "SITE_HOST", value: "" },
        { name: "SITE_URL", value: "" },
      ]);
      const archived = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${own.templateId}/archive`, {});
      expect(archived.status, archived.raw).toBe(200);
      const shown = await planOf(stackId, { revisionId: first!.id });
      expect(shown.status, shown.raw).toBe(200);
      expect((await queue(stackId, "rollback", { revisionId: first!.id, planHash: shown.body.data.planHash })).status).toBe(202);
      const revisions = await revisionsOf(stackId);
      expect(revisions).toHaveLength(3);
      expect(revisions[2]!.templateVersionId).toBe(own.versionId);
      expect(revisions[2]!.planHash).toBe(shown.body.data.planHash);
      expect(planEnv(revisions[2]!)).toEqual([
        { name: "SITE_HOST", value: "back.reader.test" },
        { name: "SITE_URL", value: "https://back.reader.test" },
      ]);
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=back.reader.test", "SITE_URL=https://back.reader.test"]);
    });

    // Issue #46 review: the plan of an earlier revision holds the address of its own time, which may have been removed since
    // and given to someone else; a way back never installs it.
    it("a way back to a revision made under an address that was removed installs the primary address of today", async () => {
      const created = await h.call(
        h.a.token,
        "POST",
        `/v1/organizations/${h.a.orgId}/app-stacks`,
        { templateVersionId: reader.versionId, name: `app-${randomUUID().slice(0, 8)}`, deploy: true, domains: [appDomain("old.reader.test")] },
        { "Idempotency-Key": randomUUID() },
      );
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId as string;
      await settle(stackId);
      const [first] = await revisionsOf(stackId);
      expect(planEnv(first!)).toContainEqual({ name: "SITE_URL", value: "https://old.reader.test" });

      const added = await add(stackId, appDomain("new.reader.test"));
      expect(added.status, added.raw).toBe(201);
      await settle(stackId);
      expect((await patch(stackId, idOf(added, "new.reader.test"), { ...OFF, primary: true })).status).toBe(200);
      await settle(stackId);
      const removed = await h.call(h.a.token, "DELETE", `${base(h.a, stackId)}/${idOf(added, "old.reader.test")}`);
      expect(removed.status, removed.raw).toBe(200);
      await settle(stackId);
      expect((await revisionsOf(stackId)).at(-1)!.id).not.toBe(first!.id);

      const shown = await planOf(stackId, { revisionId: first!.id });
      expect(shown.status, shown.raw).toBe(200);
      const back = await queue(stackId, "rollback", { revisionId: first!.id, planHash: shown.body.data.planHash });
      expect(back.status, back.raw).toBe(202);
      const wayBack = (await revisionsOf(stackId)).at(-1)!;
      expect(wayBack.planHash).toBe(shown.body.data.planHash);
      expect(planEnv(wayBack)).toEqual([
        { name: "SITE_HOST", value: "new.reader.test" },
        { name: "SITE_URL", value: "https://new.reader.test" },
      ]);
      expect(JSON.stringify(wayBack.plan)).not.toContain("old.reader.test");
      await settle(stackId);
      expect(siteEnv(stackId)).toEqual(["SITE_HOST=new.reader.test", "SITE_URL=https://new.reader.test"]);
    });

    it("a way back for a template that does not read the address queues the stored plan unchanged", async () => {
      const plain = ADDRESS_SOURCE.replace("${HP_APP_URL}", "https://fixed.example.test")
        .replace("${HP_APP_HOST}", "fixed.example.test")
        .replace(
          "services:\n",
          'x-hp-parameters:\n  - key: title\n    label: Title\n    type: string\n    default: "Notes"\n    customer: true\nservices:\n',
        )
        .replace("    environment:\n", '    environment:\n      - name: SITE_TITLE\n        value: "${title}"\n');
      const own = await h.publish(plain, `address-plain-${randomUUID().slice(0, 8)}`);
      const stackId = await running(own.versionId);
      expect((await add(stackId, appDomain("plain-back.reader.test"))).status).toBe(201);
      await settle(stackId);
      expect((await queue(stackId, "deploy", { parameters: [{ key: "title", value: "Other" }] })).status).toBe(202);
      await settle(stackId);
      const [first, second] = await revisionsOf(stackId);
      expect(second!.planHash).not.toBe(first!.planHash);

      const shown = await planOf(stackId, { revisionId: first!.id });
      expect(shown.status, shown.raw).toBe(200);
      expect((await queue(stackId, "rollback", { revisionId: first!.id, planHash: shown.body.data.planHash })).status).toBe(202);
      const wayBack = (await revisionsOf(stackId)).at(-1)!;
      expect(wayBack.id).not.toBe(first!.id);
      expect(wayBack.plan).toEqual({ ...(first!.plan as Json), revisionId: wayBack.id });
      expect(wayBack.planHash).toBe(first!.planHash);
      expect(shown.body.data.planHash).toBe(first!.planHash);
    });

    it("a deploy that changes more than the address is still refused when the template is out of the catalog", async () => {
      const titled = ADDRESS_SOURCE.replace(
        "services:\n",
        'x-hp-parameters:\n  - key: title\n    label: Title\n    type: string\n    default: "Notes"\n    customer: true\nservices:\n',
      ).replace("    environment:\n", '    environment:\n      - name: SITE_TITLE\n        value: "${title}"\n');
      const own = await h.publish(titled, `address-more-${randomUUID().slice(0, 8)}`);
      const stackId = await running(own.versionId);
      expect((await add(stackId, appDomain("more.reader.test"))).status).toBe(201);
      await settle(stackId);
      const [first] = await revisionsOf(stackId);
      const shown = await planOf(stackId, { revisionId: first!.id });
      expect((await queue(stackId, "rollback", { revisionId: first!.id, planHash: shown.body.data.planHash })).status).toBe(202);
      await settle(stackId);
      expect((await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${own.templateId}/archive`, {})).status).toBe(200);
      const before = await revisionsOf(stackId);
      // A public value changes with the address: the catalog decides, and the version is out of it.
      expectRefusal(await queue(stackId, "deploy", { parameters: [{ key: "title", value: "Other" }] }), 400, "VALIDATION_ERROR", {
        reason: "STACK_TEMPLATE_UNPUBLISHED",
      });
      expect(await revisionsOf(stackId)).toHaveLength(before.length);
    });

    it("a template that does not read the address keeps today's change: no revision, the routes refresh", async () => {
      const stackId = await running(web);
      const before = await revisionsOf(stackId);
      expect((await add(stackId, { hostname: "plain.reader.test", componentKey: "web", port: 8080 })).status).toBe(201);
      expect(await revisionsOf(stackId)).toHaveLength(before.length);
      expect(await queuedByAddress(stackId)).toHaveLength(0);
      expect((await stackOf(stackId)).desiredRevisionId).toBe(before.at(-1)!.id);
    });

    it("a template taken out of the catalog still takes the change: the installed version is kept, not looked up", async () => {
      for (const how of ["disabled", "archived"] as const) {
        const own = await h.publish(ADDRESS_SOURCE, `address-gone-${randomUUID().slice(0, 8)}`);
        const stackId = await running(own.versionId);
        const gone =
          how === "archived"
            ? await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${own.templateId}/archive`, {})
            : await h.call(h.adminToken, "PATCH", `/v1/admin/app-templates/${own.templateId}`, { enabled: false });
        expect(gone.status, gone.raw).toBe(200);
        const res = await add(stackId, appDomain(`${how}.reader.test`));
        expect(res.status, `${how}: ${res.raw}`).toBe(201);
        const revisions = await revisionsOf(stackId);
        expect(revisions.map((r) => [r.revisionNumber, r.templateVersionId]), how).toEqual([
          [1, own.versionId],
          [2, own.versionId],
        ]);
        expect(planEnv(revisions[1]!), how).toContainEqual({ name: "SITE_URL", value: `https://${how}.reader.test` });
      }
    });
  });

  it("refuses an add while the application is being deleted, and a foreign stack is 404", async () => {
    const stackId = await draft();
    await h.dbClient.db.update(appStacks).set({ status: "deleting" }).where(eq(appStacks.id, stackId));
    expectRefusal(await add(stackId, appDomain("late.example.test")), 409, "RESOURCE_LOCKED", { reason: "deleting" });
    expect(await rows(stackId)).toHaveLength(0);
    expectRefusal(await add(stackId, appDomain("x.example.test"), h.b), 404, "NOT_FOUND");
    expectRefusal(await h.call(h.b.token, "GET", base(h.b, stackId)), 404, "NOT_FOUND");
  });
});
