import { createHash } from "node:crypto";
import {
  RegistryLoginDtoSchema,
  RegistryLoginRemovedDtoSchema,
  RegistryLoginTestResultDtoSchema,
  RegistryLoginsDtoSchema,
  type AppStackImageResolveIpcRequest,
} from "@hosting-panel/contracts";
import { auditEvents, decryptSecretAesGcm, registryLoginTokenAad, registryLogins, sql } from "@hosting-panel/database";
import type { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { DOCKER_EXECUTOR_TOKEN } from "../src/tokens.js";
import { APP_TEST_MASTER_KEY, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// ADR-0036 §8.12: the administrator's routes for registry logins. The token is write-only: nothing the API answers, audits,
// queues or stores in the clear holds it.

const ROUTE = "/v1/admin/registry-logins";
const TOKEN = "SENTINEL-REGISTRY-TOKEN-5f3a9c7d1e";
const NEW_TOKEN = "SENTINEL-REPLACEMENT-TOKEN-b27e44a0c9";
const USER = "sentinel-deploy-bot";
const NEW_USER = "sentinel-new-bot";
const MISSING = "rlg_00000000000000000000000000000000";
const digestOf = (image: string): string => `sha256:${createHash("sha256").update(image).digest("hex")}`;
const secrets = [TOKEN, NEW_TOKEN, Buffer.from(TOKEN).toString("base64"), Buffer.from(NEW_TOKEN).toString("base64"), Buffer.from(TOKEN).toString("hex")];

describe("v1/admin/registry-logins: one login per registry host, the token never comes back (ADR-0036 §8.12)", () => {
  let h: AppStackHarness;
  let sim: InMemoryDockerSimulatorAdapter;
  let lookups: MockInstance<InMemoryDockerSimulatorAdapter["resolveAppStackImage"]>;
  let ghcr = "";
  let n = 0;
  const key = (): Record<string, string> => ({ "Idempotency-Key": `registry-login-${String(++n)}` });
  const admin = (method: string, path: string, body?: unknown, headers: Record<string, string> = key()) => h.call(h.adminToken, method, path, body, headers);
  const asked = (): AppStackImageResolveIpcRequest[] => lookups.mock.calls.map((call) => call[0]);

  /** Every place a token could land: the rows of the audit log, the outbox and the operations, as text. */
  async function storedText(): Promise<string> {
    const rows = await h.dbClient.db.execute(sql`
      SELECT row_to_json(a)::text AS j FROM audit_events a
      UNION ALL SELECT row_to_json(o)::text FROM outbox_events o
      UNION ALL SELECT row_to_json(p)::text FROM operations p`);
    return JSON.stringify(rows.rows);
  }
  const expectNoSecret = (text: string, label: string): void => {
    for (const secret of secrets) expect(text, label).not.toContain(secret);
  };

  beforeAll(async () => {
    h = await startAppStackHarness();
    sim = h.app.nestApp.get<InMemoryDockerSimulatorAdapter>(DOCKER_EXECUTOR_TOKEN);
    lookups = vi.spyOn(sim, "resolveAppStackImage");
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  }, 60_000);

  it("answers 401 without a session and 403 to a customer, an owner and a collaborator on every route, before it reads the body", async () => {
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const calls: [string, string][] = [
      ["GET", ROUTE],
      ["POST", ROUTE],
      ["PUT", `${ROUTE}/${MISSING}`],
      ["DELETE", `${ROUTE}/${MISSING}`],
      ["POST", `${ROUTE}/${MISSING}/test`],
    ];
    const before = await h.counts();
    const seen = new Set((await h.dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((row) => row.id));
    for (const [method, path] of calls) {
      for (const [who, token, status] of [
        ["nobody", null, 401],
        ["owner", h.a.token, 403],
        ["collaborator", collaborator.token, 403],
      ] as const) {
        // A body that is not JSON, and no Idempotency-Key: the refusal is the caller's, not the request's.
        const res = await h.call(token, method, path, method === "GET" || method === "DELETE" ? undefined : "{not json");
        expect(res.status, `${who} ${method} ${path}`).toBe(status);
      }
    }
    // A refused caller changes nothing but the log: one denied row for each 403 (two callers, five routes), none for a 401.
    const added = (await h.dbClient.db.select().from(auditEvents)).filter((row) => !seen.has(row.id));
    expect(added.map((row) => (row.details as { outcome?: unknown }).outcome)).toEqual(Array.from({ length: 10 }, () => "denied"));
    expect(await h.counts()).toEqual({ ...before, audit_events: before.audit_events! + 10 });
  });

  it("lists nothing at first, and adds a login: the DTO has the host, the username and a flag for the token, never the token", async () => {
    const empty = await admin("GET", ROUTE);
    expect(empty.status).toBe(200);
    expect(RegistryLoginsDtoSchema.parse(empty.body.data)).toEqual({ logins: [] });

    const res = await admin("POST", ROUTE, { host: "ghcr.io", username: USER, token: TOKEN });
    expect(res.status).toBe(201);
    const dto = RegistryLoginDtoSchema.parse(res.body.data);
    expect(dto).toMatchObject({ host: "ghcr.io", username: USER, tokenSet: true, publishedTemplateVersions: 0 });
    expect(Object.keys(res.body.data).sort()).toEqual(["host", "id", "publishedTemplateVersions", "tokenSet", "updatedAt", "username"]);
    expectNoSecret(res.raw, "the answer of the add");
    ghcr = dto.id;

    const listed = await admin("GET", ROUTE);
    expect(RegistryLoginsDtoSchema.parse(listed.body.data).logins.map((login) => login.host)).toEqual(["ghcr.io"]);
    expectNoSecret(listed.raw, "the list");
  });

  it("stores the token encrypted, bound to its row and to the secrets key, and nowhere in the clear", async () => {
    const raw = await h.dbClient.db.execute(sql`SELECT row_to_json(r)::text AS j, token_ciphertext_base64 AS c, token_iv_base64 AS i, token_auth_tag_base64 AS t FROM registry_logins r WHERE id = ${ghcr}`);
    const row = raw.rows[0] as { j: string; c: string; i: string; t: string };
    expectNoSecret(row.j, "the stored row");
    expect(decryptSecretAesGcm({ ...registryLoginTokenAad(ghcr), ciphertextBase64: row.c, ivBase64: row.i, authTagBase64: row.t, masterKey: APP_TEST_MASTER_KEY })).toBe(TOKEN);
  });

  it("requires an Idempotency-Key on the three writes, and not on the reads", async () => {
    const before = await h.counts();
    for (const [method, path, body] of [
      ["POST", ROUTE, { host: "quay.io", username: USER, token: TOKEN }],
      ["PUT", `${ROUTE}/${ghcr}`, { username: NEW_USER, token: NEW_TOKEN }],
      ["DELETE", `${ROUTE}/${ghcr}`, undefined],
    ] as const) {
      const res = await admin(method, path, body, {});
      expect(res.status, `${method} without a key`).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(res.body.error.details).toEqual([expect.objectContaining({ field: "Idempotency-Key", reason: "MISSING_IDEMPOTENCY_KEY" })]);
      expectNoSecret(res.raw, `${method} without a key`);
    }
    expect(await h.counts()).toEqual(before);
    expect((await admin("GET", ROUTE, undefined, {})).status).toBe(200);
  });

  it("refuses a second login for a host with a conflict that does not repeat what was sent, and stores nothing", async () => {
    const before = await h.counts();
    const res = await admin("POST", ROUTE, { host: "ghcr.io", username: NEW_USER, token: NEW_TOKEN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ALREADY_EXISTS");
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: "host", reason: "registry_host_taken" })]);
    expectNoSecret(res.raw, "the conflict");
    expect(res.raw).not.toContain(NEW_USER);
    // The host is read in lowercase, as an image name gives it, so capitals name the same login.
    const capitals = await admin("POST", ROUTE, { host: " GHCR.IO ", username: NEW_USER, token: NEW_TOKEN });
    expect(capitals.status).toBe(409);
    expect(capitals.body.error.details).toEqual([expect.objectContaining({ field: "host", reason: "registry_host_taken" })]);
    expect(await h.counts()).toEqual(before);
  });

  it("refuses a host that is not a public registry name, an unknown field and a token with a control character, without echoing the values", async () => {
    const before = await h.counts();
    const bad: [string, unknown][] = [
      ["a host with a path", { host: "ghcr.io/owner", username: USER, token: TOKEN }],
      ["a host of this server", { host: "localhost:5000", username: USER, token: TOKEN }],
      ["an address", { host: "10.0.0.5", username: USER, token: TOKEN }],
      ["index.docker.io", { host: "index.docker.io", username: USER, token: TOKEN }],
      ["no username", { host: "quay.io", token: TOKEN }],
      ["no token", { host: "quay.io", username: USER }],
      ["a token with a control character", { host: "quay.io", username: USER, token: `${TOKEN}\u0000x` }],
      ["an empty token", { host: "quay.io", username: USER, token: "   " }],
      ["an unknown field", { host: "quay.io", username: USER, token: TOKEN, password: NEW_TOKEN }],
      ["an array", [TOKEN]],
      ["text", TOKEN],
    ];
    for (const [name, body] of bad) {
      const res = await admin("POST", ROUTE, body);
      expect(res.status, name).toBe(400);
      expect(res.body.error.code, name).toBe("VALIDATION_ERROR");
      expectNoSecret(res.raw, name);
      expect(res.raw, name).not.toContain(USER);
    }
    // A body that is not JSON: the answer is a fixed text, whatever the parser said about the bytes.
    const broken = await admin("POST", ROUTE, `{"host":"quay.io","username":"${USER}","token":"${TOKEN}" nope}`);
    expect(broken.status).toBe(400);
    expectNoSecret(broken.raw, "a body that is not JSON");
    expect(broken.raw).not.toContain(USER);
    expect(await h.counts()).toEqual(before);
  });

  it("replaces the username and the token of a login: the id and the host stay, the old token is gone, the answer holds no token", async () => {
    const res = await admin("PUT", `${ROUTE}/${ghcr}`, { username: NEW_USER, token: NEW_TOKEN });
    expect(res.status).toBe(200);
    expect(RegistryLoginDtoSchema.parse(res.body.data)).toMatchObject({ id: ghcr, host: "ghcr.io", username: NEW_USER, tokenSet: true });
    expectNoSecret(res.raw, "the answer of the replacement");
    const raw = await h.dbClient.db.execute(sql`SELECT row_to_json(r)::text AS j, token_ciphertext_base64 AS c, token_iv_base64 AS i, token_auth_tag_base64 AS t FROM registry_logins r WHERE id = ${ghcr}`);
    const row = raw.rows[0] as { j: string; c: string; i: string; t: string };
    expectNoSecret(row.j, "the replaced row");
    expect(decryptSecretAesGcm({ ...registryLoginTokenAad(ghcr), ciphertextBase64: row.c, ivBase64: row.i, authTagBase64: row.t, masterKey: APP_TEST_MASTER_KEY })).toBe(NEW_TOKEN);

    for (const [name, body] of [
      ["a host in the body", { host: "quay.io", username: USER, token: TOKEN }],
      ["no token", { username: USER }],
      ["an empty username", { username: "", token: TOKEN }],
    ] as const) {
      const bad = await admin("PUT", `${ROUTE}/${ghcr}`, body);
      expect(bad.status, name).toBe(400);
      expectNoSecret(bad.raw, name);
    }
    const unknown = await admin("PUT", `${ROUTE}/${MISSING}`, { username: USER, token: TOKEN });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("NOT_FOUND");
    expectNoSecret(unknown.raw, "an unknown login");
    for (const id of ["not-an-id", "RLG_00000000000000000000000000000000", "rlg_zz"]) {
      expect((await admin("PUT", `${ROUTE}/${id}`, { username: USER, token: TOKEN })).status, id).toBe(404);
      expect((await admin("DELETE", `${ROUTE}/${id}`)).status, id).toBe(404);
      expect((await admin("POST", `${ROUTE}/${id}/test`, { image: "ghcr.io/owner/app" })).status, id).toBe(404);
    }
  });

  it("tests a login with a digest lookup of an image of its host, under that login; the token goes to the executor and to no answer", async () => {
    lookups.mockClear();
    const image = "ghcr.io/owner/app:1.0";
    const res = await admin("POST", `${ROUTE}/${ghcr}/test`, { image });
    expect(res.status).toBe(200);
    expect(RegistryLoginTestResultDtoSchema.parse(res.body.data)).toEqual({ ok: true, digest: digestOf(image) });
    expectNoSecret(res.raw, "the test");
    expect(asked()).toEqual([{ image, registryAuth: { host: "ghcr.io", username: NEW_USER, token: NEW_TOKEN } }]);
  });

  it("refuses an image of another host, and a name that is not a public registry name, before any call to the executor", async () => {
    lookups.mockClear();
    const cases: [string, string, string][] = [
      ["an image of another registry", "quay.io/owner/app", "host_mismatch"],
      ["a Docker Hub name", "nginx", "host_mismatch"],
      ["a Docker Hub name with a path", "library/nginx:1.27", "host_mismatch"],
      ["the Hub spelled out", "docker.io/library/nginx", "host_mismatch"],
      ["the host in capitals", "GHCR.IO/owner/app", "invalid"],
      ["a pinned reference", `ghcr.io/owner/app@sha256:${"a".repeat(64)}`, "invalid"],
      ["a scheme", "https://ghcr.io/owner/app", "invalid"],
      ["a server of this host", "localhost:5000/app", "registry_not_public"],
    ];
    for (const [name, image, reason] of cases) {
      const res = await admin("POST", `${ROUTE}/${ghcr}/test`, { image });
      expect(res.status, name).toBe(400);
      expect(res.body.error.code, name).toBe("VALIDATION_ERROR");
      expect(res.body.error.details, name).toEqual([expect.objectContaining({ field: "image", reason })]);
      expectNoSecret(res.raw, name);
    }
    for (const body of [{}, { image: "" }, { image: "ghcr.io/owner/app", token: NEW_TOKEN }, { image: 5 }]) {
      const res = await admin("POST", `${ROUTE}/${ghcr}/test`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expectNoSecret(res.raw, JSON.stringify(body));
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it("says ok false when the registry gives no digest, whatever the reason, and a plain failure when the executor cannot answer", async () => {
    sim.appStacks.failNextAppStackStep("resolve", "pull_failed");
    const refused = await admin("POST", `${ROUTE}/${ghcr}/test`, { image: "ghcr.io/owner/private" });
    expect(refused.status).toBe(200);
    expect(RegistryLoginTestResultDtoSchema.parse(refused.body.data)).toEqual({ ok: false, digest: null });
    expectNoSecret(refused.raw, "a refused login");

    sim.appStacks.failNextAppStackStep("resolve", "engine_unavailable");
    const down = await admin("POST", `${ROUTE}/${ghcr}/test`, { image: "ghcr.io/owner/private" });
    expect(down.status).toBeGreaterThanOrEqual(500);
    expect(down.body.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
    expectNoSecret(down.raw, "an executor that is down");
  });

  it("counts the published template versions that name the host, on the list and on the removal, which is allowed", async () => {
    const { templateId } = await h.publish();
    const demo = await admin("POST", ROUTE, { host: "registry.example.invalid", username: USER, token: TOKEN });
    expect(demo.status).toBe(201);
    expect(demo.body.data.publishedTemplateVersions).toBe(1);

    const listed = RegistryLoginsDtoSchema.parse((await admin("GET", ROUTE)).body.data);
    expect(listed.logins.map((login) => [login.host, login.publishedTemplateVersions])).toEqual([
      ["ghcr.io", 0],
      ["registry.example.invalid", 1],
    ]);

    const removed = await admin("DELETE", `${ROUTE}/${demo.body.data.id as string}`);
    expect(removed.status).toBe(200);
    expect(RegistryLoginRemovedDtoSchema.parse(removed.body.data)).toEqual({ id: demo.body.data.id, host: "registry.example.invalid", publishedTemplateVersions: 1 });
    expectNoSecret(removed.raw, "the removal");
    expect((await admin("DELETE", `${ROUTE}/${demo.body.data.id as string}`)).status).toBe(404);
    expect(RegistryLoginsDtoSchema.parse((await admin("GET", ROUTE)).body.data).logins.map((login) => login.host)).toEqual(["ghcr.io"]);

    // A template that is not published names the host, and counts for nothing.
    const off = await admin("PATCH", `/v1/admin/app-templates/${templateId}`, { enabled: false });
    expect(off.status).toBe(200);
    const again = await admin("POST", ROUTE, { host: "registry.example.invalid", username: USER, token: TOKEN });
    expect(again.body.data.publishedTemplateVersions).toBe(0);
  });

  it("audits each write with the id and the host, and never the username or the token", async () => {
    const rows = await h.dbClient.db.select({ action: auditEvents.action, targetType: auditEvents.targetType, targetId: auditEvents.targetId, details: auditEvents.details }).from(auditEvents);
    const mine = rows.filter((row) => row.action.startsWith("admin.registry_login."));
    expect(mine.map((row) => row.action).sort()).toEqual([
      "admin.registry_login.create",
      "admin.registry_login.create",
      "admin.registry_login.create",
      "admin.registry_login.remove",
      "admin.registry_login.test",
      "admin.registry_login.test",
      "admin.registry_login.update",
    ]);
    for (const row of mine) {
      expect(row.targetType).toBe("registry_login");
      expect(row.targetId).toMatch(/^rlg_[a-f0-9]{32}$/);
      expect(Object.keys(row.details as object).filter((name) => !["outcome", "requestId"].includes(name)).sort()).toEqual(row.action.endsWith(".test") ? ["host", "ok"] : ["host"]);
    }
    const text = await storedText();
    expectNoSecret(text, "the audit log, the outbox and the operations");
    for (const name of [USER, NEW_USER]) expect(text).not.toContain(name);
  });
});

// Issue #378: a server whose application templates are off has no use for a login: no image is ever pulled there.
describe("v1/admin/registry-logins on a server without application templates (issue #378)", () => {
  let h: AppStackHarness;
  // The stacks flag stays on: the routes read the templates flag, and a read of the other one would let them through.
  const admin = (method: string, path: string, body?: unknown, headers: Record<string, string> = { "Idempotency-Key": "registry-login-off" }) =>
    h.call(h.adminToken, method, path, body, headers);
  const logins = async (): Promise<number> => (await h.dbClient.db.select({ id: registryLogins.id }).from(registryLogins)).length;
  const calls: [string, string, unknown][] = [
    ["GET", ROUTE, undefined],
    ["POST", ROUTE, { host: "ghcr.io", username: USER, token: TOKEN }],
    ["PUT", `${ROUTE}/${MISSING}`, { username: USER, token: TOKEN }],
    ["DELETE", `${ROUTE}/${MISSING}`, undefined],
    ["POST", `${ROUTE}/${MISSING}/test`, { image: "ghcr.io/owner/app" }],
  ];

  beforeAll(async () => {
    h = await startAppStackHarness({ appFeatures: { applicationTemplatesAvailable: false, applicationStacksAvailable: true } });
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  }, 60_000);

  it("answers a server administrator NOT_SUPPORTED on every route, whatever the key and the body, and writes nothing", async () => {
    const before = await h.counts();
    for (const [method, path, body] of calls) {
      for (const [what, sent, headers] of [
        ["a good request", body, undefined],
        ["no Idempotency-Key", body, {}],
        ["a body that does not validate", method === "GET" || method === "DELETE" ? undefined : { unexpected: true }, {}],
      ] as const) {
        const res = await admin(method, path, sent, headers);
        expect(res.status, `${method} ${path}, ${what}`).toBe(422);
        expect(res.body.error.code, `${method} ${path}, ${what}`).toBe("NOT_SUPPORTED");
        expect(res.body.error.details, `${method} ${path}, ${what}`).toEqual([expect.objectContaining({ reason: "STACK_UNSUPPORTED_FEATURE" })]);
        expect(res.raw, `${method} ${path}, ${what}`).not.toContain(TOKEN);
      }
    }
    expect(await logins()).toBe(0);
    expect(await h.counts()).toEqual(before);
  });

  it("still answers 401 without a session and 403 to a customer, with a denied row for the 403: the administrator check comes first", async () => {
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const seen = new Set((await h.dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((row) => row.id));
    for (const [method, path, body] of calls) {
      for (const [who, token, status] of [
        ["nobody", null, 401],
        ["owner", h.a.token, 403],
        ["collaborator", collaborator.token, 403],
      ] as const) {
        const res = await h.call(token, method, path, body);
        expect(res.status, `${who} ${method} ${path}`).toBe(status);
      }
    }
    const added = (await h.dbClient.db.select().from(auditEvents)).filter((row) => !seen.has(row.id));
    expect(added.map((row) => (row.details as { outcome?: unknown }).outcome)).toEqual(Array.from({ length: 10 }, () => "denied"));
    expect(await logins()).toBe(0);
  });
});
