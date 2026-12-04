import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, AdminAppStackDtoSchema, findForbiddenPublicDtoKeys } from "@hosting-panel/contracts";
import {
  appStackVolumes,
  appStacks,
  asc,
  auditEvents,
  builtInAppTemplateItems,
  and,
  ensureBuiltInAppTemplates,
  eq,
  operations,
  resourceQuotas,
} from "@hosting-panel/database";
import { ExecutorCodedError, InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// ADR-0045: a server administrator opens the files of a volume of a customer's application, only while it is stopped.
// The program that works on the files is the sites' own and has its own tests (docker-executor); here is what the API
// decides: who may, which volume, in which state, how a refusal reads, and what is written about it.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const [HTTP_CACHE, WORKER_STORAGE] = APP_BUILT_IN_TEMPLATES as readonly [(typeof APP_BUILT_IN_TEMPLATES)[number], (typeof APP_BUILT_IN_TEMPLATES)[number]];
const FILE_AUDITS = ["read", "upload", "folder.create", "move", "delete"].map((s) => `admin.app_stack.files.${s}`);
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const unb64 = (data: string) => Buffer.from(data, "base64").toString("utf8");

const files = (stackId: string, key: string, tail = "") => `/v1/admin/app-stacks/${stackId}/volumes/${key}/files${tail}`;

describe("the administrator's files of an application's volume (ADR-0045)", () => {
  let h: AppStackHarness;
  let sim: InMemoryDockerSimulatorAdapter;
  let storageId = ""; // worker-storage: one volume, «data»
  let cacheId = ""; // HTTP cache: no volume at all
  let draftId = ""; // installed, never deployed

  const stacksPath = (tail = "") => `/v1/organizations/${h.a.orgId}/app-stacks${tail}`;
  const idem = () => ({ "Idempotency-Key": randomUUID() });

  async function drain(stackId: string): Promise<void> {
    for (let round = 0; round < 12; round += 1) {
      await h.app.outboxWorker.processPendingOnce();
      const open = (await h.dbClient.db.select().from(operations).where(eq(operations.resourceId, stackId))).filter((o) =>
        ["queued", "running", "processing"].includes(o.status),
      );
      if (open.length === 0) return;
    }
    throw new Error("the operation never settled");
  }

  async function install(versionId: string, name: string, extra: Json = {}): Promise<string> {
    const res = await h.call(h.a.token, "POST", stacksPath(), { templateVersionId: versionId, name, deploy: true, ...extra }, idem());
    if (res.status !== 202 && res.status !== 201) throw new Error(`install of ${name}: ${res.raw}`);
    const stackId = res.body.data.stackId as string;
    await drain(stackId);
    return stackId;
  }

  /** The customer's own stop or start, run to its end. */
  async function act(stackId: string, action: "stop" | "start"): Promise<void> {
    const res = await h.call(h.a.token, "POST", stacksPath(`/${stackId}/${action}`), {}, idem());
    expect(res.status, res.raw).toBe(202);
    await drain(stackId);
  }

  const statusOf = async (stackId: string) => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!.status;
  // Audit rows cannot be deleted, so a test counts only the ones written since it began, oldest first.
  let seenAudits = new Set<string>();
  const audits = async (action: string) =>
    (await h.dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action)).orderBy(asc(auditEvents.timestamp)))
      .filter((a) => !seenAudits.has(a.id));
  const allFileAudits = async () => (await Promise.all(FILE_AUDITS.map((a) => audits(a)))).flat();

  const list = (stackId: string, key: string, path = "", as: string | null = h.adminToken) =>
    h.call(as, "GET", files(stackId, key, path === "" ? "" : `?path=${encodeURIComponent(path)}`));
  const mkdir = (stackId: string, key: string, path: string, as: string | null = h.adminToken) =>
    h.call(as, "POST", files(stackId, key, "/folders"), { path });
  const upload = (stackId: string, key: string, path: string, text: string, as: string | null = h.adminToken) =>
    h.call(as, "PUT", files(stackId, key, "/content"), { path, uploadId: randomUUID(), offset: 0, dataBase64: b64(text), final: true, overwrite: true });
  const readText = async (stackId: string, key: string, path: string, as: string | null = h.adminToken) =>
    h.call(as, "GET", files(stackId, key, `/content?path=${encodeURIComponent(path)}`));

  beforeAll(async () => {
    sim = new InMemoryDockerSimulatorAdapter();
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST], dockerExecutor: sim, terminalSweepIntervalMs: null });
    await ensureBuiltInAppTemplates(h.dbClient.db, builtInAppTemplateItems());
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    for (const template of [HTTP_CACHE, WORKER_STORAGE]) {
      const on = await h.call(h.adminToken, "PATCH", `/v1/admin/app-templates/${template.templateId}`, { enabled: true });
      if (on.status !== 200) throw new Error(`enable ${template.slug}: ${on.raw}`);
    }
    storageId = await install(WORKER_STORAGE.versionId, "night-jobs", { parameters: [{ key: "worker_interval_seconds", value: 5 }] });
    cacheId = await install(HTTP_CACHE.versionId, "shop-cache");
    draftId = await install(HTTP_CACHE.versionId, "not-yet", { deploy: false });
    expect(await statusOf(storageId)).toBe("running");
  }, 240_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    Object.defineProperty(sim, "isRuntimeAvailable", { value: true, configurable: true });
    sim.setEngineReachable(true);
    // The application is left running, as the next test expects it.
    if ((await statusOf(storageId)) === "stopped") await act(storageId, "start");
    await h.dbClient.db.update(appStackVolumes).set({ status: "present" }).where(eq(appStackVolumes.stackId, storageId));
    seenAudits = new Set((await h.dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((a) => a.id));
  });

  afterAll(async () => {
    await h?.close();
  }, 60_000);

  it("names the volumes an administrator may open on the page of the application: the present ones, by key", async () => {
    const page = await h.call(h.adminToken, "GET", `/v1/admin/app-stacks/${storageId}`);
    expect(page.status, page.raw).toBe(200);
    const dto = AdminAppStackDtoSchema.parse(page.body.data);
    expect(dto.volumes).toEqual([{ key: "data" }]);
    expect(findForbiddenPublicDtoKeys(page.body.data)).toEqual([]);
    expect(page.raw).not.toContain("hp_"); // no Docker name

    const none = await h.call(h.adminToken, "GET", `/v1/admin/app-stacks/${cacheId}`);
    expect(AdminAppStackDtoSchema.parse(none.body.data).volumes).toEqual([]);
    // A volume that is no longer there is not offered.
    await h.dbClient.db.update(appStackVolumes).set({ status: "removed" }).where(eq(appStackVolumes.stackId, storageId));
    const gone = await h.call(h.adminToken, "GET", `/v1/admin/app-stacks/${storageId}`);
    expect(AdminAppStackDtoSchema.parse(gone.body.data).volumes).toEqual([]);
  });

  it("refuses everyone but a server administrator on every route, and calls the executor for none", async () => {
    await act(storageId, "stop");
    const spy = vi.spyOn(sim, "appStackFiles");
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const body = { path: "x" };
    for (const [who, token] of [["owner", h.a.token], ["collaborator", collaborator.token], ["another customer", h.b.token], ["no session", null]] as const) {
      const want = token === null ? 401 : 403;
      const results = [
        await list(storageId, "data", "", token),
        await readText(storageId, "data", "x", token),
        await h.call(token, "PUT", files(storageId, "data", "/content"), { ...body, uploadId: randomUUID(), offset: 0, dataBase64: "", final: true, overwrite: true }),
        await h.call(token, "POST", files(storageId, "data", "/folders"), body),
        await h.call(token, "POST", files(storageId, "data", "/move"), { from: "a", to: "b" }),
        await h.call(token, "POST", files(storageId, "data", "/delete"), { paths: ["a"] }),
      ];
      for (const res of results) {
        expect(res.status, who).toBe(want);
        expect(res.raw).not.toContain("night-jobs");
      }
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await allFileAudits()).toHaveLength(0);
  });

  it("opens nothing while the application runs, and says why; the executor is not called", async () => {
    expect(await statusOf(storageId)).toBe("running");
    const spy = vi.spyOn(sim, "appStackFiles");
    for (const res of [await list(storageId, "data"), await readText(storageId, "data", "x"), await upload(storageId, "data", "x", "y"), await mkdir(storageId, "data", "d")]) {
      expect(res.status, res.raw).toBe(409);
      expect(res.body.error).toMatchObject({ code: "RESOURCE_LOCKED", message: "Stop the application to open its files.", details: [{ reason: "app_not_stopped" }] });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await allFileAudits()).toHaveLength(0);
  });

  it("opens nothing while a change of the application runs, even when its stored status says stopped", async () => {
    await act(storageId, "stop");
    const spy = vi.spyOn(sim, "appStackFiles");
    // A start the customer has asked for and the outbox has not run yet: the operation holds the application's lock.
    const start = await h.call(h.a.token, "POST", stacksPath(`/${storageId}/start`), {}, idem());
    expect(start.status, start.raw).toBe(202);
    const during = await list(storageId, "data");
    expect(during.status, during.raw).toBe(409);
    expect(during.body.error).toMatchObject({ code: "RESOURCE_LOCKED", details: [{ reason: "app_changing" }] });
    expect(spy).not.toHaveBeenCalled();
    await drain(storageId);
    expect(await statusOf(storageId)).toBe("running");
  });

  it("answers an application the API calls stopped with the executor's own refusal, when a container still runs", async () => {
    // The stored status is a record; the containers are the truth: the executor refuses, and the answer is the same 409.
    await h.dbClient.db.update(appStacks).set({ status: "stopped" }).where(eq(appStacks.id, storageId));
    const res = await list(storageId, "data");
    expect(res.status, res.raw).toBe(409);
    expect(res.body.error).toMatchObject({ code: "RESOURCE_LOCKED", details: [{ reason: "app_changing" }] });
    expect(res.raw).not.toMatch(/hp_|\/var\/lib\/docker|STACK_BUSY/);
    await h.dbClient.db.update(appStacks).set({ status: "running" }).where(eq(appStacks.id, storageId));
  });

  it("goes round on a stopped application: folder, upload, list, read, move, delete, and one audit row each", async () => {
    await act(storageId, "stop");
    sim.appStacks.seedAppStackFiles(storageId, "data", [{ path: "seed.txt", kind: "file", data: "from the image" }]);

    const first = await list(storageId, "data");
    expect(first.status, first.raw).toBe(200);
    expect((first.body.data.entries as Json[]).map((e) => e.name)).toEqual(["seed.txt"]);
    expect(first.body.data.truncated).toBe(false);
    expect(findForbiddenPublicDtoKeys(first.body.data)).toEqual([]);

    expect((await mkdir(storageId, "data", "conf")).status).toBe(204);
    const sent = await upload(storageId, "data", "conf/app.ini", "name = night\n");
    expect(sent.status, sent.raw).toBe(200);
    expect(sent.body.data).toEqual({ received: 13 });
    const inside = await list(storageId, "data", "conf");
    expect((inside.body.data.entries as Json[]).map((e) => [e.name, e.kind, e.size])).toEqual([["app.ini", "file", 13]]);

    const read = await readText(storageId, "data", "conf/app.ini");
    expect(read.status, read.raw).toBe(200);
    expect(unb64(read.body.data.dataBase64)).toBe("name = night\n");
    expect(read.body.data.eof).toBe(true);
    // A second chunk of the same file is not a second open.
    expect((await h.call(h.adminToken, "GET", files(storageId, "data", `/content?path=conf%2Fapp.ini&offset=5&length=4`))).status).toBe(200);

    expect((await h.call(h.adminToken, "POST", files(storageId, "data", "/move"), { from: "conf/app.ini", to: "conf/site.ini" })).status).toBe(204);
    expect((await h.call(h.adminToken, "POST", files(storageId, "data", "/delete"), { paths: ["conf/site.ini", "seed.txt"] })).status).toBe(204);
    expect(((await list(storageId, "data", "conf")).body.data.entries as Json[])).toEqual([]);

    // A file that is not there is the executor's NOT_FOUND, worded here.
    const missing = await readText(storageId, "data", "nothing.txt");
    expect(missing.status, missing.raw).toBe(404);

    const rows = await allFileAudits();
    // Five rows, one for each change and one for the file that was opened; a list and a second chunk write none.
    expect([...rows.map((r) => r.action)].sort()).toEqual(FILE_AUDITS.slice().sort());
    for (const row of rows) {
      expect(row).toMatchObject({ actorId: h.admin.userId, organizationId: h.a.orgId, targetType: "app_stack", targetId: storageId });
      expect((row.details as Json).volumeKey).toBe("data");
    }
    const byAction = (suffix: string) => rows.find((r) => r.action === `admin.app_stack.files.${suffix}`)!.details as Json;
    expect(byAction("folder.create")).toMatchObject({ path: "conf" });
    expect(byAction("upload")).toMatchObject({ path: "conf/app.ini", size: 13 });
    expect(byAction("read")).toMatchObject({ path: "conf/app.ini" });
    expect(byAction("move")).toMatchObject({ from: "conf/app.ini", to: "conf/site.ini" });
    expect(byAction("delete")).toMatchObject({ paths: ["conf/site.ini", "seed.txt"], count: 2 });
    // Where, never what: no content, no Docker name, no host path.
    const text = JSON.stringify(rows);
    expect(text).not.toContain("name = night");
    expect(text).not.toContain(b64("name = night\n"));
    expect(text).not.toMatch(/hp_|\/var\/lib\/docker|\/files/);
    expect(await audits("admin.app_stack.files.read")).toHaveLength(1);
  });

  it("writes an upload in chunks, the audit row only at the last one, and cuts a long path in the row", async () => {
    await act(storageId, "stop");
    const uploadId = randomUUID();
    const put = (offset: number, text: string, final: boolean) =>
      h.call(h.adminToken, "PUT", files(storageId, "data", "/content"), { path: "big.txt", uploadId, offset, dataBase64: b64(text), final, overwrite: true });
    const one = await put(0, "abc", false);
    expect(one.status, one.raw).toBe(200);
    expect(one.body.data).toEqual({ received: 3 });
    expect(await audits("admin.app_stack.files.upload")).toHaveLength(0);
    const two = await put(3, "def", true);
    expect(two.body.data).toEqual({ received: 6 });
    const [row] = await audits("admin.app_stack.files.upload");
    expect(row!.details).toMatchObject({ volumeKey: "data", path: "big.txt", size: 6 });
    expect(unb64((await readText(storageId, "data", "big.txt")).body.data.dataBase64)).toBe("abcdef");

    // A path of 302 characters, made folder by folder: the sites' own limit is 1024, the row keeps the first 256.
    const d = "d".repeat(100);
    const de = `${d}/${"e".repeat(100)}`;
    const def = `${de}/${"f".repeat(100)}`;
    for (const path of [d, de, def]) expect((await mkdir(storageId, "data", path)).status, `${path.length} characters`).toBe(204);
    const rows = await audits("admin.app_stack.files.folder.create");
    expect(rows.map((r) => ((r.details as Json).path as string).length)).toEqual([100, 201, 256]);
    expect((rows[2]!.details as Json).path).toBe(def.slice(0, 256));
  });

  it("answers 404 for a volume that is unknown, not present, another application's, or of an application without one", async () => {
    await act(storageId, "stop");
    const spy = vi.spyOn(sim, "appStackFiles");
    const cases: Array<[string, string]> = [
      [storageId, "nope"],
      [storageId, "Data"],
      [storageId, "x".repeat(65)],
      [cacheId, "data"],
      [draftId, "data"],
      ["stk_missing", "data"],
      ["Bad-Id", "data"],
    ];
    for (const [stackId, key] of cases) {
      for (const res of [await list(stackId, key), await mkdir(stackId, key, "d")]) {
        expect(res.status, `${stackId}/${key}`).toBe(404);
        expect(res.body.error.code).toBe("NOT_FOUND");
      }
    }
    for (const status of ["pending", "retained", "removed", "missing"] as const) {
      await h.dbClient.db.update(appStackVolumes).set({ status }).where(and(eq(appStackVolumes.stackId, storageId), eq(appStackVolumes.volumeKey, "data")));
      const res = await list(storageId, "data");
      expect(res.status, status).toBe(404);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await allFileAudits()).toHaveLength(0);
  });

  it("answers 404 for an application that was deleted", async () => {
    const name = "short-lived";
    const goneId = await install(WORKER_STORAGE.versionId, name, { parameters: [{ key: "worker_interval_seconds", value: 5 }] });
    await act(goneId, "stop");
    expect((await list(goneId, "data")).status).toBe(200);
    const del = await h.call(h.a.token, "DELETE", stacksPath(`/${goneId}`), { confirmName: name, destroyData: true }, idem());
    expect(del.status, del.raw).toBe(202);
    await drain(goneId);
    const res = await list(goneId, "data");
    expect(res.status, res.raw).toBe(404);
  }, 60_000);

  it("answers a refusal of the executor with one sentence of its own: nothing of the engine reaches the client", async () => {
    await act(storageId, "stop");
    const ENGINE = "SENTINEL_ENGINE no such container hp_x /var/lib/docker/volumes/hp_x";
    const spy = vi.spyOn(sim, "appStackFiles");

    spy.mockRejectedValueOnce(new Error(ENGINE));
    const engine = await list(storageId, "data");
    expect(engine.status, engine.raw).toBe(503);
    expect(engine.body.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");

    spy.mockRejectedValueOnce(new ExecutorCodedError(ENGINE, "NOT_FOUND"));
    const notFound = await readText(storageId, "data", "x");
    expect(notFound.status, notFound.raw).toBe(404);

    spy.mockRejectedValueOnce(new ExecutorCodedError(ENGINE, "NOT_SUPPORTED"));
    const unsupported = await list(storageId, "data");
    expect(unsupported.status, unsupported.raw).toBe(503);

    spy.mockRejectedValueOnce(Object.assign(new Error(ENGINE), { ambiguousOutcome: true }));
    const ambiguous = await mkdir(storageId, "data", "d");
    expect(ambiguous.status, ambiguous.raw).toBe(502);
    expect(ambiguous.body.error.code).toBe("OPERATION_AMBIGUOUS");

    for (const res of [engine, notFound, unsupported, ambiguous]) {
      expect(res.raw).not.toContain("SENTINEL_ENGINE");
      expect(res.raw).not.toMatch(/hp_x|\/var\/lib\/docker/);
    }
    // A change that was refused leaves no row.
    expect(await allFileAudits()).toHaveLength(0);
  });

  it("answers 503 when the runtime is off or the engine cannot be reached, and 400 for a request that is not one", async () => {
    await act(storageId, "stop");
    Object.defineProperty(sim, "isRuntimeAvailable", { value: false, configurable: true });
    const off = await list(storageId, "data");
    expect(off.status, off.raw).toBe(503);
    expect(off.body.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
    Object.defineProperty(sim, "isRuntimeAvailable", { value: true, configurable: true });

    sim.setEngineReachable(false);
    const down = await list(storageId, "data");
    expect(down.status, down.raw).toBe(503);
    sim.setEngineReachable(true);

    for (const res of [
      await h.call(h.adminToken, "GET", files(storageId, "data", "?path=..%2Fetc")),
      await h.call(h.adminToken, "GET", files(storageId, "data", "/content")),
      await h.call(h.adminToken, "POST", files(storageId, "data", "/folders"), {}),
      await h.call(h.adminToken, "POST", files(storageId, "data", "/folders"), { path: "a/.htpanel-x" }),
      await h.call(h.adminToken, "POST", files(storageId, "data", "/move"), { from: "a", to: "a/b" }),
      await h.call(h.adminToken, "POST", files(storageId, "data", "/delete"), { paths: [] }),
      await h.call(h.adminToken, "PUT", files(storageId, "data", "/content"), { path: "a", extra: 1 }),
    ]) {
      expect(res.status, res.raw).toBe(400);
    }
    expect(await allFileAudits()).toHaveLength(0);
  });
});

describe("the administrator's files of an application while applications are off", () => {
  let h: AppStackHarness;
  let sim: InMemoryDockerSimulatorAdapter;

  beforeAll(async () => {
    sim = new InMemoryDockerSimulatorAdapter();
    h = await startAppStackHarness({ appFeatures: {}, dockerExecutor: sim, terminalSweepIntervalMs: null });
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  }, 60_000);

  it("answers the administrator 422 on every route and still refuses an owner with 403", async () => {
    const spy = vi.spyOn(sim, "appStackFiles");
    const path = (tail = "") => files("stk_any", "data", tail);
    const results = [
      await h.call(h.adminToken, "GET", path()),
      await h.call(h.adminToken, "GET", path("/content?path=a")),
      await h.call(h.adminToken, "PUT", path("/content"), { path: "a", uploadId: randomUUID(), offset: 0, dataBase64: "", final: true, overwrite: true }),
      await h.call(h.adminToken, "POST", path("/folders"), { path: "a" }),
      await h.call(h.adminToken, "POST", path("/move"), { from: "a", to: "b" }),
      await h.call(h.adminToken, "POST", path("/delete"), { paths: ["a"] }),
    ];
    for (const res of results) {
      expect(res.status, res.raw).toBe(422);
      expect(res.body.error).toMatchObject({ code: "NOT_SUPPORTED", details: [{ reason: "STACK_UNSUPPORTED_FEATURE" }] });
    }
    const owner = await h.call(h.a.token, "GET", path());
    expect(owner.status, owner.raw).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });
});
