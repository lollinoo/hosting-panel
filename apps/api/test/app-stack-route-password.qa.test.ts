// #347 over HTTP: the password of a protected address that is NEW or CHANGED is refused when it is too easy to guess,
// with the field in the details, on the form that adds an address and on the one that changes its options. A password
// stored long ago is never looked at again: its address loads, and is edited, without a change of password.
import { randomUUID } from "node:crypto";
import {
  APP_IMAGE_ALLOWLIST,
  APP_ROUTE_PASSWORD_HASH_PATTERN,
  APP_ROUTE_PASSWORD_WEAK_MESSAGE,
  generateAppRoutePassword,
} from "@hosting-panel/contracts";
import { appStackDomains, eq } from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apr1Verifier } from "../src/app-stacks/apr1.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const STRONG = "Routing-Canary-Pass-0001";
const OFF = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };
/** What a person typed before this rule existed: it is stored, and it keeps working. */
const OLD_WEAK = "password1234";

describe("a protected address refuses a password that is too easy to guess (#347)", () => {
  let h: AppStackHarness;
  let notes: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    notes = (await h.publish()).versionId;
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const base = (stackId: string) => `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/domains`;
  const host = (label: string) => `${label}-${randomUUID().slice(0, 8)}.example.test`;
  const add = (stackId: string, body: unknown) => h.call(h.a.token, "POST", base(stackId), body);
  const patch = (stackId: string, domainId: string, body: unknown) => h.call(h.a.token, "PATCH", `${base(stackId)}/${domainId}`, body);
  const rows = (stackId: string) => h.dbClient.db.select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));

  async function draft(): Promise<string> {
    const res = await h.call(
      h.a.token,
      "POST",
      `/v1/organizations/${h.a.orgId}/app-stacks`,
      { templateVersionId: notes, name: `app-${randomUUID().slice(0, 8)}`, deploy: false },
      { "Idempotency-Key": randomUUID() },
    );
    expect(res.status, res.raw).toBe(201);
    return res.body.data.stackId as string;
  }

  function expectWeak(res: Awaited<ReturnType<typeof add>>, password: string): void {
    expect(res.status, res.raw).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.details).toContainEqual(expect.objectContaining({ field: "protection.password", message: APP_ROUTE_PASSWORD_WEAK_MESSAGE }));
    // The reply names the field and the reason, never the password.
    expect(res.raw).not.toContain(password);
  }

  const WEAK: readonly (readonly [string, string])[] = [
    ["one character repeated", "aaaaaaaaaaaa"],
    ["two characters alternating", "abababababab"],
    ["a run of letters", "abcdefghijkl"],
    ["a run of digits", "123456789012"],
    ["a row of the keyboard", "qwertyuiop12"],
    ["a common password", "password1234"],
    ["a common password with a year", "Welcome2026!"],
    ["the name of the panel", "admin1234567"],
    ["the name of the application the panel hosts", "wordpress123"],
  ];

  describe("adding an address", () => {
    it.each(WEAK)("%s is a 400 VALIDATION_ERROR on protection.password, and nothing is stored", async (_kind, password) => {
      const stackId = await draft();
      const before = await h.counts();
      const res = await add(stackId, { hostname: host("shop"), componentKey: "app", port: 8080, protection: { username: "guest", password } });
      expectWeak(res, password);
      expect(await rows(stackId)).toEqual([]);
      expect(await h.counts()).toEqual(before);
    });

    it("refuses the user name as the password, in any case", async () => {
      const stackId = await draft();
      const res = await add(stackId, { hostname: host("shop"), componentKey: "app", port: 8080, protection: { username: "team-notes-admin", password: "Team-Notes-Admin" } });
      expectWeak(res, "Team-Notes-Admin");
      expect(await rows(stackId)).toEqual([]);
    });

    it("accepts a strong password typed by a person, and one the form generated", async () => {
      const stackId = await draft();
      for (const password of [STRONG, generateAppRoutePassword()]) {
        const res = await add(stackId, { hostname: host("shop"), componentKey: "app", port: 8080, protection: { username: "guest", password } });
        expect(res.status, res.raw).toBe(201);
        expect(res.raw).not.toContain(password);
      }
      expect((await rows(stackId)).map((r) => r.accessPasswordHash)).toEqual([expect.stringMatching(APP_ROUTE_PASSWORD_HASH_PATTERN), expect.stringMatching(APP_ROUTE_PASSWORD_HASH_PATTERN)]);
    });
  });

  describe("changing the options of an address", () => {
    it.each(WEAK)("%s is a 400 VALIDATION_ERROR on protection.password, and the address is as it was", async (_kind, password) => {
      const stackId = await draft();
      const created = await add(stackId, { hostname: host("shop"), componentKey: "app", port: 8080 });
      const id = (created.body.data as Json[])[0]!.id as string;
      const before = await h.counts();
      const res = await patch(stackId, id, { ...OFF, compression: true, protection: { username: "guest", password } });
      expectWeak(res, password);
      expect((await rows(stackId))[0]).toMatchObject({ compression: false, accessUsername: null, accessPasswordHash: null });
      expect(await h.counts()).toEqual(before);
    });

    it("refuses a weak new password on an address that already has a strong one, and keeps the strong one", async () => {
      const stackId = await draft();
      const created = await add(stackId, { hostname: host("shop"), componentKey: "app", port: 8080, protection: { username: "guest", password: STRONG } });
      const id = (created.body.data as Json[])[0]!.id as string;
      const stored = (await rows(stackId))[0]!.accessPasswordHash!;
      expectWeak(await patch(stackId, id, { ...OFF, protection: { username: "guest", password: OLD_WEAK } }), OLD_WEAK);
      expect((await rows(stackId))[0]!.accessPasswordHash).toBe(stored);
    });
  });

  describe("a password stored before the rule", () => {
    /** An address whose stored verifier is of a password the rule would refuse today. */
    async function withOldPassword(): Promise<{ stackId: string; id: string; stored: string }> {
      const stackId = await draft();
      const created = await add(stackId, { hostname: host("old"), componentKey: "app", port: 8080 });
      const id = (created.body.data as Json[])[0]!.id as string;
      const stored = apr1Verifier(OLD_WEAK);
      await h.dbClient.db.update(appStackDomains).set({ accessUsername: "guest", accessPasswordHash: stored }).where(eq(appStackDomains.id, id));
      return { stackId, id, stored };
    }

    it("still loads, and its user name is still shown", async () => {
      const { stackId, id } = await withOldPassword();
      const listed = await h.call(h.a.token, "GET", base(stackId));
      expect(listed.status, listed.raw).toBe(200);
      expect((listed.body.data as Json[]).find((d) => d.id === id)).toMatchObject({ protection: { username: "guest" } });
      expect(listed.raw).not.toContain(OLD_WEAK);
    });

    it("is edited without changing its password: the user name alone keeps it, and so do the other options", async () => {
      const { stackId, id, stored } = await withOldPassword();
      const res = await patch(stackId, id, { ...OFF, compression: true, protection: { username: "guest" } });
      expect(res.status, res.raw).toBe(200);
      expect(await rows(stackId).then((r) => r[0])).toMatchObject({ compression: true, accessUsername: "guest", accessPasswordHash: stored });
      const renamed = await patch(stackId, id, { ...OFF, compression: true, protection: { username: "team.one" } });
      expect(renamed.status, renamed.raw).toBe(200);
      expect(await rows(stackId).then((r) => r[0])).toMatchObject({ accessUsername: "team.one", accessPasswordHash: stored });
    });

    it("is replaced only by a password that passes the rule", async () => {
      const { stackId, id, stored } = await withOldPassword();
      expectWeak(await patch(stackId, id, { ...OFF, protection: { username: "guest", password: OLD_WEAK } }), OLD_WEAK);
      expect((await rows(stackId))[0]!.accessPasswordHash).toBe(stored);
      const res = await patch(stackId, id, { ...OFF, protection: { username: "guest", password: STRONG } });
      expect(res.status, res.raw).toBe(200);
      const next = (await rows(stackId))[0]!.accessPasswordHash!;
      expect(next).not.toBe(stored);
      expect(apr1Verifier(STRONG, next.split("$")[2])).toBe(next);
    });
  });
});
