import { randomUUID } from "node:crypto";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_IMAGE_ALLOWLIST,
  AdminAppStackBackupsDtoSchema,
  AdminAppStackDownloadAcceptedDtoSchema,
  AppStackArchiveChunkDtoSchema,
  MANUAL_BACKUPS_KEPT,
  isTerminalOperationStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appStackBackups,
  appStacks,
  auditEvents,
  backupTargets,
  eq,
  getPolicy,
  operationSteps,
  operations,
  resourceQuotas,
  setPolicyTargets,
} from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BackupSchedulerService } from "../src/backups/backup-scheduler.service.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

// #61 through HTTP: the server administrator downloads one application backup as a tar archive. The real worker and
// the executor simulator; what each step of the worker does is in app-stack-backup-runtime.unit.test.ts.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** One data volume, no secret, images on the code allowlist. */
const STORAGE_SOURCE = APP_BUILT_IN_TEMPLATES[1]!.source;
const LOCAL = `bkt_${"7".repeat(32)}`;
const OTHER_TARGET = `bkt_${"3".repeat(32)}`;
const TARGET_NAME = "Deposito-Riservato";
const DAY = 86_400_000;

describe("the administrator's download of an application backup (#61)", () => {
  let h: AppStackHarness;
  let storage: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ runtimeBackend: "linux-systemd", allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    storage = (await h.publish(STORAGE_SOURCE)).versionId;
    await h.dbClient.db.insert(backupTargets).values({ id: LOCAL, kind: "local", name: TARGET_NAME });
    await setPolicyTargets(h.dbClient.db, (await getPolicy(h.dbClient.db, "default_site")).id, [LOCAL]);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const db = () => h.dbClient.db;
  const base = (c: HarnessCustomer) => `/v1/organizations/${c.orgId}/app-stacks`;
  const admin = "/v1/admin/app-stacks";
  const idem = (key: string = randomUUID()) => ({ "Idempotency-Key": key });
  const act = (stackId: string, verb: string, token = h.a.token) => h.call(token, "POST", `${base(h.a)}/${stackId}/${verb}`, {}, idem());
  const backups = (stackId: string, token = h.adminToken) => h.call(token, "GET", `${admin}/${stackId}/backups`);
  const prepare = (stackId: string, backupId: string, body: unknown = {}, token = h.adminToken, key?: string) =>
    h.call(token, "POST", `${admin}/${stackId}/backups/${backupId}/download`, body, idem(key));
  const read = (stackId: string, backupId: string, query = "offset=0&length=524288", token = h.adminToken) =>
    h.call(token, "GET", `${admin}/${stackId}/backups/${backupId}/download?${query}`);
  const stackRow = async (stackId: string) => (await db().select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const opsOf = (stackId: string) => db().select().from(operations).where(eq(operations.resourceId, stackId));
  const downloadsOf = async (stackId: string) => (await opsOf(stackId)).filter((op) => op.kind === "stack.download");
  const rowOf = async (backupId: string) => (await db().select().from(appStackBackups).where(eq(appStackBackups.id, backupId)))[0]!;
  const audits = (action: string, stackId: string) =>
    db().select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, stackId)));

  /** Runs the worker until nothing of this application is open. */
  async function settle(stackId: string): Promise<string> {
    const worker = h.app.nestApp.get(OutboxWorkerService);
    for (let round = 0; round < 12; round += 1) {
      await worker.processPendingOnce();
      if ((await opsOf(stackId)).every((op) => isTerminalOperationStatus(op.status))) break;
    }
    expect((await opsOf(stackId)).filter((op) => !isTerminalOperationStatus(op.status))).toEqual([]);
    return (await stackRow(stackId)).status;
  }

  async function running(name = `app-${randomUUID().slice(0, 8)}`): Promise<string> {
    const res = await h.call(h.a.token, "POST", base(h.a), { templateVersionId: storage, name, deploy: true }, idem());
    expect(res.status, res.raw).toBe(202);
    const stackId = res.body.data.stackId as string;
    expect(await settle(stackId)).toBe("running");
    return stackId;
  }

  /** A finished backup of the application, made by its customer; returns its id. */
  async function saved(stackId: string): Promise<string> {
    const before = await stackRow(stackId);
    const res = await act(stackId, "backups");
    expect(res.status, res.raw).toBe(202);
    expect(await settle(stackId)).toBe(before.status);
    const listed = await backups(stackId);
    expect(listed.status, listed.raw).toBe(200);
    return listed.body.data.backups[0].id as string;
  }

  /** Reads the whole archive range by range; returns its parts. */
  async function readAll(stackId: string, backupId: string): Promise<Json[]> {
    const parts: Json[] = [];
    for (let offset = 0, round = 0; round < 50; round += 1) {
      const res = await read(stackId, backupId, `offset=${offset}&length=524288`);
      expect(res.status, res.raw).toBe(200);
      AppStackArchiveChunkDtoSchema.parse(res.body.data);
      parts.push(res.body.data);
      offset += Buffer.from(res.body.data.dataBase64 as string, "base64").length;
      if (res.body.data.eof) return parts;
    }
    throw new Error("the archive never ended");
  }

  it("is the server administrator's alone: every other caller is refused on the three routes, and a customer has no route of their own", async () => {
    const stackId = await running("riservato");
    const backupId = await saved(stackId);
    // A refusal is audited by the guard: what must not change is everything else.
    const rows = async () => ({ ...(await h.counts()), audit_events: 0 });
    const before = await rows();
    const urls = [
      ["GET", `${admin}/${stackId}/backups`],
      ["POST", `${admin}/${stackId}/backups/${backupId}/download`],
      ["GET", `${admin}/${stackId}/backups/${backupId}/download?offset=0&length=1024`],
    ] as const;
    for (const token of [h.a.token, h.b.token]) {
      for (const [method, url] of urls) {
        const res = await h.call(token, method, url, method === "POST" ? {} : undefined, idem());
        expect(res.status, `${method} ${url}`).toBe(403);
      }
    }
    for (const [method, url] of urls) {
      expect((await h.call(null, method, url, method === "POST" ? {} : undefined, idem())).status, `${method} ${url}`).toBe(401);
    }
    // The customer's own tree has no such route: nothing there starts or reads an archive.
    const own = `${base(h.a)}/${stackId}/backups/${backupId}/download`;
    expect((await h.call(h.a.token, "POST", own, {}, idem())).status).toBe(404);
    expect((await h.call(h.a.token, "GET", `${own}?offset=0&length=1024`)).status).toBe(404);
    expect(await rows()).toEqual(before);
    expect(await downloadsOf(stackId)).toEqual([]);
    expect(await audits("admin.app_stack.backup.download", stackId)).toEqual([]);
  });

  it("lists the good backups with the name of their destination and no archive, and an application without any answers an empty list", async () => {
    const empty = await running("senza-copie");
    expect((await backups(empty)).body.data).toEqual({ available: true, backups: [] });

    const stackId = await running("elenco");
    const backupId = await saved(stackId);
    const res = await backups(stackId);
    expect(res.status, res.raw).toBe(200);
    const data = AdminAppStackBackupsDtoSchema.parse(res.body.data);
    expect(data.available).toBe(true);
    expect(data.backups).toHaveLength(1);
    expect(data.backups[0]).toMatchObject({
      id: backupId,
      kind: "manual",
      destinations: [{ targetId: LOCAL, name: TARGET_NAME, kind: "local" }],
      archive: null,
    });
    // Nothing of the repository leaks: no snapshot, no job, no path.
    expect(res.raw).not.toMatch(/snapshot|jobId|archiveOperationId|\/srv|restic/i);
    expect((await backups("asx_unknown000000000000000000")).status).toBe(404);
    expect((await backups("not-an-id")).status).toBe(404);
  });

  it("prepares the archive without stopping the application, which keeps its status and its lock the whole time", async () => {
    const stackId = await running("sempre-acceso");
    const backupId = await saved(stackId);
    const opsBefore = (await opsOf(stackId)).length;
    const ofTheApplication = async () => (await opsOf(stackId)).filter((o) => o.kind !== "stack.download").map((o) => o.id).sort();
    const own = await ofTheApplication();

    const res = await prepare(stackId, backupId);
    expect(res.status, res.raw).toBe(202);
    const accepted = AdminAppStackDownloadAcceptedDtoSchema.parse(res.body.data);
    expect(accepted).toMatchObject({ stackId, backupId });
    // Queued, not run: the application is as it was, and its lock is the download's.
    expect((await stackRow(stackId)).status).toBe("running");
    expect((await opsOf(stackId)).length).toBe(opsBefore + 1);
    const [op] = await downloadsOf(stackId);
    expect(op).toMatchObject({ id: accepted.operationId, status: expect.stringMatching(/pending|queued/), organizationId: h.a.orgId });

    const preparing = await backups(stackId);
    expect(preparing.body.data.backups[0].archive).toEqual({ status: "preparing", readyUntil: null, problem: null });
    const early = await read(stackId, backupId);
    expect(early.status, early.raw).toBe(409);
    expect(early.body.error.code).toBe("RESOURCE_LOCKED");
    expect(early.body.error.details).toContainEqual(expect.objectContaining({ reason: "archive_preparing" }));

    // While it is prepared the customer's own actions wait for it, and nothing of theirs is lost.
    const stop = await act(stackId, "stop");
    expect(stop.status, stop.raw).toBe(409);

    expect(await settle(stackId)).toBe("running");
    const [done] = await downloadsOf(stackId);
    expect(done).toMatchObject({ status: "succeeded" });
    // The job reads the snapshot: the application is not stopped, started or looked at.
    const steps = await db().select().from(operationSteps).where(eq(operationSteps.operationId, done!.id));
    expect(steps.map((s) => s.key).sort()).toEqual(["prepare", "settle", "validate"]);
    expect(await ofTheApplication()).toEqual(own);
    expect(h.sim.backupState.appStackArchives().filter((job) => job.jobId === accepted.operationId)).toEqual([
      expect.objectContaining({ stackId, snapshotId: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    ]);
    // The administrator's own attempts never hold the customer back afterwards.
    expect((await act(stackId, "restart")).status).toBeLessThan(500);
    await settle(stackId);
  });

  it("is no operation of the customer: their page, their list and their read by id show nothing of it while it runs and after it fails (#61 review)", async () => {
    const stackId = await running("riservato-bis");
    const backupId = await saved(stackId);
    const ordinary = (await opsOf(stackId)).find((op) => op.kind === "stack.backup")!;
    h.sim.backupState.failNext("no_space");
    const accepted = await prepare(stackId, backupId);
    expect(accepted.status, accepted.raw).toBe(202);
    const opId = accepted.body.data.operationId as string;
    const adminUserId = (await downloadsOf(stackId))[0]!.requestedByUserId!;
    expect(adminUserId).toBeTruthy();

    const orgOps = `/v1/organizations/${h.a.orgId}/operations`;
    const customerSees = async (phase: string) => {
      const detail = await h.call(h.a.token, "GET", `${base(h.a)}/${stackId}`);
      expect(detail.status, `${phase}: ${detail.raw}`).toBe(200);
      // Not their operation: no id to follow, no "Installation" panel. The page says the platform works on it, as for a clean-up.
      expect(detail.body.data, phase).toMatchObject({ activeOperationId: null });
      const list = await h.call(h.a.token, "GET", `${orgOps}?limit=100`);
      expect(list.status, `${phase}: ${list.raw}`).toBe(200);
      const ofStack = await h.call(h.a.token, "GET", `${orgOps}?limit=100&resourceId=${stackId}`);
      const ofKind = await h.call(h.a.token, "GET", `${orgOps}?kind=stack.download`);
      const byId = await h.call(h.a.token, "GET", `${orgOps}/${opId}`);
      // The same answer as for an operation that does not exist (the 404 names only the id that was asked).
      const unknown = await h.call(h.a.token, "GET", `${orgOps}/op_${"0".repeat(32)}`);
      expect(byId.status, `${phase}: ${byId.raw}`).toBe(404);
      expect(byId.body.error, phase).toEqual({ ...unknown.body.error, message: byId.body.error.message, requestId: byId.body.error.requestId });
      expect(byId.body.error.message, phase).toBe(`Operation '${opId}' not found.`);
      for (const res of [detail, list, ofStack, ofKind]) {
        expect(res.raw, phase).not.toContain(opId);
        expect(res.raw, phase).not.toContain(adminUserId);
        expect(res.raw, phase).not.toContain("stack.download");
      }
      expect(byId.raw, phase).not.toContain(adminUserId);
      expect(ofKind.body.data, phase).toEqual([]);
      expect(ofKind.body.meta.total, phase).toBe(0);
      // The customer's own operations are still read, with the same total as the rows listed.
      const ids = (list.body.data as Json[]).map((op) => op.id);
      expect(ids, phase).toContain(ordinary.id);
      expect(list.body.meta.total, phase).toBe(list.body.data.length);
      return detail.body.data as Json;
    };

    const running_ = await customerSees("queued");
    expect(running_.platformWork).toBe("backups_cleanup");
    expect(running_.allowedActions).toEqual([]);
    // The administrator's own view of it is unchanged.
    expect((await backups(stackId)).body.data.backups[0].archive).toEqual({ status: "preparing", readyUntil: null, problem: null });

    expect(await settle(stackId)).toBe("running");
    expect((await downloadsOf(stackId))[0]).toMatchObject({ status: "failed" });
    const after = await customerSees("failed");
    expect(after.platformWork).toBeNull();
    expect((await backups(stackId)).body.data.backups[0].archive).toEqual({ status: "failed", readyUntil: null, problem: "no_space" });
  });

  it("reads the archive range by range under the name of the application, and leaves one audit row for the request and one for the first read, with ids only", async () => {
    const stackId = await running("tutto-il-file");
    const backupId = await saved(stackId);
    const accepted = (await prepare(stackId, backupId)).body.data as Json;
    await settle(stackId);

    const ready = (await backups(stackId)).body.data.backups[0].archive as Json;
    expect(ready).toMatchObject({ status: "ready", problem: null });
    expect(Date.parse(ready.readyUntil as string)).toBeGreaterThan(Date.now());

    const parts = await readAll(stackId, backupId);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.at(-1)!.eof).toBe(true);
    const bytes = parts.reduce((sum, part) => sum + Buffer.from(part.dataBase64 as string, "base64").length, 0);
    expect(bytes).toBe(parts[0]!.size);
    expect(new Set(parts.map((part) => part.fileName)).size).toBe(1);
    expect(parts[0]!.fileName).toMatch(/^tutto-il-file-backup-\d{4}-\d{2}-\d{2}-\d{4}\.tar$/);
    // A range that is not valid is a refusal of the request, not of the archive.
    expect((await read(stackId, backupId, "offset=-1&length=10")).status).toBe(400);
    expect((await read(stackId, backupId, "offset=0&length=99999999")).status).toBe(400);

    const asked = await audits("admin.app_stack.backup.download", stackId);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ actorId: h.admin.userId, organizationId: h.a.orgId });
    expect(Object.keys(asked[0]!.details as Json).sort()).toEqual(["backupId", "operationId", "outcome", "requestId", "targetId"]);
    expect(asked[0]!.details).toMatchObject({ backupId, targetId: LOCAL, operationId: accepted.operationId });
    // Only the first range is audited, whatever the number of ranges that follow.
    const fetched = await audits("admin.app_stack.backup.download.fetched", stackId);
    expect(fetched).toHaveLength(1);
    expect(Object.keys(fetched[0]!.details as Json).sort()).toEqual(["backupId", "operationId", "outcome", "requestId", "targetId"]);
  });

  it("asking again while the archive is kept answers with the same operation and queues nothing", async () => {
    const stackId = await running("una-sola-volta");
    const backupId = await saved(stackId);
    const first = (await prepare(stackId, backupId)).body.data as Json;
    // Still preparing, with another key: the same one.
    const second = await prepare(stackId, backupId);
    expect(second.status, second.raw).toBe(202);
    expect(second.body.data.operationId).toBe(first.operationId);
    await settle(stackId);
    // Ready: the same one again, and no second job at the executor.
    const third = await prepare(stackId, backupId);
    expect(third.body.data.operationId).toBe(first.operationId);
    expect(await downloadsOf(stackId)).toHaveLength(1);
    expect(h.sim.backupState.appStackArchives().filter((job) => job.stackId === stackId)).toHaveLength(1);
    // The same key with the same request is the same answer too; with another backup it is a conflict.
    const key = randomUUID();
    const again = await prepare(stackId, backupId, {}, h.adminToken, key);
    expect(again.status, again.raw).toBe(202);
  });

  it("a backup of another application, one that did not succeed, one that is unknown and a destination it was not copied to are all the same 404", async () => {
    const mine = await running("mio");
    const other = await running("altro");
    const mineBackup = await saved(mine);
    const otherBackup = await saved(other);
    const failedBackup = await saved(mine);
    await db().update(appStackBackups).set({ status: "failed" }).where(eq(appStackBackups.id, failedBackup));
    const before = await h.counts();

    const refused = async (res: Awaited<ReturnType<typeof prepare>>, what: string) => {
      expect(res.status, `${what}: ${res.raw}`).toBe(404);
      expect(res.body.error.code, what).toBe("NOT_FOUND");
    };
    await refused(await prepare(mine, otherBackup), "another application's backup");
    await refused(await prepare(mine, failedBackup), "a failed backup");
    await refused(await prepare(mine, "asb_000000000000000000000000"), "an unknown backup");
    await refused(await prepare(mine, "not-an-id"), "an id that is none");
    await refused(await prepare(mine, mineBackup, { targetId: OTHER_TARGET }), "a destination without a copy");
    await refused(await read(mine, otherBackup), "reading another application's backup");
    await refused(await read(mine, failedBackup), "reading a failed backup");
    expect(await h.counts()).toEqual(before);
    expect(await downloadsOf(mine)).toEqual([]);
    expect(await downloadsOf(other)).toEqual([]);

    // The body is strict: nothing but the destination.
    const bad = await prepare(mine, mineBackup, { format: "tar.age", recipient: "age1x" });
    expect(bad.status, bad.raw).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    expect(await downloadsOf(mine)).toEqual([]);
  });

  it("an application the customer deleted has no page, so no list, no archive and no read", async () => {
    const stackId = await running("addio");
    const backupId = await saved(stackId);
    expect((await prepare(stackId, backupId)).status).toBe(202);
    await settle(stackId);
    const removed = await h.call(h.a.token, "DELETE", `${base(h.a)}/${stackId}`, { confirmName: "addio", destroyData: true }, idem());
    expect(removed.status, removed.raw).toBe(202);
    await settle(stackId);
    expect((await stackRow(stackId)).deletedAt).not.toBeNull();
    expect((await backups(stackId)).status).toBe(404);
    expect((await prepare(stackId, backupId)).status).toBe(404);
    expect((await read(stackId, backupId)).status).toBe(404);
  });

  it("a lock held by another action refuses the request and changes nothing; once it ends the archive is prepared", async () => {
    const stackId = await running("occupato");
    const backupId = await saved(stackId);
    expect((await act(stackId, "stop")).status).toBe(202);
    const before = await h.counts();
    const res = await prepare(stackId, backupId);
    expect(res.status, res.raw).toBe(409);
    expect(res.body.error.code).toBe("RESOURCE_LOCKED");
    expect(await h.counts()).toEqual(before);
    expect(await downloadsOf(stackId)).toEqual([]);
    expect((await rowOf(backupId)).archiveOperationId).toBeNull();
    expect(await settle(stackId)).toBe("stopped");
    // A stopped application is read as well as a running one: its copy is in the repository.
    expect((await prepare(stackId, backupId)).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
    expect((await readAll(stackId, backupId)).at(-1)!.eof).toBe(true);
  });

  it("an archive the executor dropped is 404 for the read, and the row forgets it so the page stops offering it", async () => {
    const stackId = await running("scaduto");
    const backupId = await saved(stackId);
    await prepare(stackId, backupId);
    await settle(stackId);
    expect((await read(stackId, backupId)).status).toBe(200);

    h.sim.backupState.expireArchives();
    const gone = await read(stackId, backupId);
    expect(gone.status, gone.raw).toBe(404);
    expect(gone.body.error.details).toContainEqual(expect.objectContaining({ reason: "archive_gone" }));
    expect(await rowOf(backupId)).toMatchObject({ archiveStatus: null, archiveReadyUntil: null });
    expect((await backups(stackId)).body.data.backups[0].archive).toBeNull();

    // Preparing it again makes a new one, from a new operation.
    const again = await prepare(stackId, backupId);
    expect(again.status, again.raw).toBe(202);
    await settle(stackId);
    expect((await readAll(stackId, backupId)).at(-1)!.eof).toBe(true);
    expect(await downloadsOf(stackId)).toHaveLength(2);
  });

  it("an archive past its time is gone for the read even when the executor still has the file", async () => {
    const stackId = await running("troppo-tardi");
    const backupId = await saved(stackId);
    await prepare(stackId, backupId);
    await settle(stackId);
    await db()
      .update(appStackBackups)
      .set({ archiveReadyUntil: new Date(Date.now() - 1_000) })
      .where(eq(appStackBackups.id, backupId));
    expect((await backups(stackId)).body.data.backups[0].archive).toBeNull();
    const gone = await read(stackId, backupId);
    expect(gone.status, gone.raw).toBe(404);
    expect(gone.body.error.details).toContainEqual(expect.objectContaining({ reason: "archive_gone" }));
  });

  it("a job that fails says why on the page and leaves the application as it was, never unknown", async () => {
    const stackId = await running("senza-spazio");
    const backupId = await saved(stackId);
    h.sim.backupState.failNext("no_space");
    expect((await prepare(stackId, backupId)).status).toBe(202);
    expect(await settle(stackId)).toBe("running");
    expect((await downloadsOf(stackId))[0]).toMatchObject({ status: "failed" });
    expect((await backups(stackId)).body.data.backups[0].archive).toEqual({ status: "failed", readyUntil: null, problem: "no_space" });
    const read404 = await read(stackId, backupId);
    expect(read404.status, read404.raw).toBe(404);
    // Asking again after a failure queues a new job: the failed one is not reused.
    expect((await prepare(stackId, backupId)).status).toBe(202);
    await settle(stackId);
    expect((await backups(stackId)).body.data.backups[0].archive).toMatchObject({ status: "ready" });
  });

  it("one archive is kept per application: a new one releases the previous at the executor and clears its mark", async () => {
    const stackId = await running("uno-per-volta");
    const first = await saved(stackId);
    const second = await saved(stackId);
    expect(second).not.toBe(first);
    const spy = vi.spyOn(h.sim, "backups");
    try {
      const a = (await prepare(stackId, first)).body.data as Json;
      await settle(stackId);
      const b = (await prepare(stackId, second)).body.data as Json;
      await settle(stackId);
      expect(b.operationId).not.toBe(a.operationId);
      expect((await rowOf(first)).archiveOperationId).toBeNull();
      expect((await rowOf(second)).archiveOperationId).toBe(b.operationId);
      expect((await read(stackId, first)).status).toBe(404);
      expect((await read(stackId, second)).status).toBe(200);
      const listed = (await backups(stackId)).body.data.backups as Json[];
      expect(listed.find((item) => item.id === first)!.archive).toBeNull();
      expect(listed.find((item) => item.id === second)!.archive).toMatchObject({ status: "ready" });
    } finally {
      spy.mockRestore();
    }
  });

  it("a backup that retention removes takes its archive with it", async () => {
    const stackId = await running("ritenzione");
    const kept: string[] = [];
    for (let n = 0; n < MANUAL_BACKUPS_KEPT; n += 1) kept.push(await saved(stackId));
    // The first one made: the one the next manual backup pushes out of the slots.
    const oldest = kept[0]!;
    await prepare(stackId, oldest);
    await settle(stackId);
    const archive = (await rowOf(oldest)).archiveOperationId!;
    expect(archive).toBeTruthy();

    const spy = vi.spyOn(h.sim, "backups");
    try {
      await saved(stackId);
      // The next night's clean-up is what removes it: ask for it now.
      const { enqueueAppStackPrune } = await import("../src/app-stacks/app-stack-backup-retention.js");
      const { ensurePlatformOpsOrg } = await import("../src/backups/backup-scheduler.service.js");
      await ensurePlatformOpsOrg(db());
      expect(await enqueueAppStackPrune(db(), stackId)).toBe(true);
      await settle(stackId);
      expect(await db().select().from(appStackBackups).where(eq(appStackBackups.id, oldest))).toEqual([]);
      expect(spy.mock.calls.map(([req]) => req).filter((req) => req.action === "discardArchive")).toContainEqual({ action: "discardArchive", jobId: archive });
    } finally {
      spy.mockRestore();
    }
  });

  it("the delete of the application releases its archive and is not held up by it", async () => {
    const stackId = await running("via-tutto");
    const backupId = await saved(stackId);
    await prepare(stackId, backupId);
    await settle(stackId);
    const archive = (await rowOf(backupId)).archiveOperationId!;
    const spy = vi.spyOn(h.sim, "backups");
    try {
      const removed = await h.call(h.a.token, "DELETE", `${base(h.a)}/${stackId}`, { confirmName: "via-tutto", destroyData: true }, idem());
      expect(removed.status, removed.raw).toBe(202);
      await settle(stackId);
      expect((await stackRow(stackId)).deletedAt).not.toBeNull();
      expect(spy.mock.calls.map(([req]) => req).filter((req) => req.action === "discardArchive")).toContainEqual({ action: "discardArchive", jobId: archive });
      // The executor answered, so the row no longer names the archive: the observer's start-up release (#357) skips it.
      expect(await rowOf(backupId)).toMatchObject({ archiveOperationId: null, archiveStatus: null });
    } finally {
      spy.mockRestore();
    }
  });

  it("the night's backup waits for a download that holds the application, and is not skipped for it", async () => {
    const stackId = await running("notte-e-download");
    const on = await h.call(h.a.token, "PUT", `${base(h.a)}/${stackId}/backup-schedule`, { enabled: true });
    expect(on.status, on.raw).toBe(200);
    const backupId = await saved(stackId);
    const night = new Date(Math.floor(Date.now() / DAY) * DAY + 61 * DAY + 23 * 3_600_000);
    const nightly = async () => (await opsOf(stackId)).filter((op) => op.idempotencyKey?.startsWith(`app-backup:${stackId}:`));
    const scheduler = h.app.nestApp.get(BackupSchedulerService);

    expect((await prepare(stackId, backupId)).status).toBe(202);
    await scheduler.tick(night);
    await scheduler.tick(night);
    expect(await nightly()).toHaveLength(0);
    const schedule = await h.call(h.a.token, "GET", `${base(h.a)}/${stackId}/backup-schedule`);
    expect(schedule.body.data.lastSkip).toBeNull();

    await settle(stackId);
    await scheduler.tick(night);
    expect(await nightly()).toHaveLength(1);
    await settle(stackId);
    await h.call(h.a.token, "PUT", `${base(h.a)}/${stackId}/backup-schedule`, { enabled: false });
  });
});
