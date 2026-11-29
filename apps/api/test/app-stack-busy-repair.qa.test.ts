import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST } from "@hosting-panel/contracts";
import { appStacks, eq, operations, resourceQuotas, sql } from "@hosting-panel/database";
import type { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { DOCKER_EXECUTOR_TOKEN } from "../src/tokens.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// Issue #94: an application can be left in a busy status with no operation in flight (the delete's fallback cancels
// its operation, or the guard's settle fails after the definite error). Only the boot repaired it; the worker's
// recovery pass now does, for the applications nobody wrote for five minutes, at most once a minute.

const MINUTE = 60_000;

describe("an application left busy with nothing in flight is repaired by the recovery pass (issue #94)", () => {
  let h: AppStackHarness;
  let sim: InMemoryDockerSimulatorAdapter;
  let worker: OutboxWorkerService;
  let storage: string;
  /** The injected clock of the recovery passes. It only moves forward: the worker keeps the time of its last repair. */
  let clock = Date.now();

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    sim = h.app.nestApp.get<InMemoryDockerSimulatorAdapter>(DOCKER_EXECUTOR_TOKEN);
    worker = h.app.nestApp.get(OutboxWorkerService);
    storage = (await h.publish(APP_BUILT_IN_TEMPLATES[1]!.source)).versionId;
  }, 120_000);

  afterEach(async () => {
    await dropTriggers();
  });

  afterAll(async () => {
    await h?.close();
  }, 60_000);

  const exec = (statement: string) => h.dbClient.db.execute(sql.raw(statement));
  async function dropTriggers(): Promise<void> {
    await exec("DROP TRIGGER IF EXISTS test_refuse_processing ON operations");
    await exec("DROP FUNCTION IF EXISTS test_refuse_processing()");
    await exec("DROP TRIGGER IF EXISTS test_refuse_delete_failed ON app_stacks");
    await exec("DROP FUNCTION IF EXISTS test_refuse_delete_failed()");
  }
  /** Makes every update of `table` that matches `condition` fail, as a database that refuses the write would. */
  async function refuse(name: string, table: string, condition: string): Promise<void> {
    await exec(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
    await exec(`CREATE TRIGGER ${name} BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION ${name}()`);
  }

  const path = (stackId = "", tail = "") => `/v1/organizations/${h.a.orgId}/app-stacks${stackId ? `/${stackId}` : ""}${tail}`;
  const idem = () => ({ "Idempotency-Key": randomUUID() });
  const del = (stackId: string, name: string) => h.call(h.a.token, "DELETE", path(stackId), { confirmName: name, destroyData: false }, idem());
  const stackRow = async (stackId: string) => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const opsOf = (stackId: string) => h.dbClient.db.select().from(operations).where(eq(operations.resourceId, stackId));
  const lastDelete = async (stackId: string) => (await opsOf(stackId)).filter((o) => o.kind === "stack.delete").at(-1)!;
  const expireLease = (operationId: string) =>
    h.dbClient.db.update(operations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(operations.id, operationId));
  /** One recovery pass at `to`: the worker's clock is the injected one, and the repair's bound is read from it. */
  function passAt(to: number) {
    clock = to;
    return worker.recoverUnknownOperations(new Date(to));
  }
  /** The last write to the application was `ms` before `at`. */
  const writtenBefore = (stackId: string, at: number, ms: number) =>
    h.dbClient.db.update(appStacks).set({ updatedAt: new Date(at - ms) }).where(eq(appStacks.id, stackId));

  async function drain(stackId: string): Promise<void> {
    for (let round = 0; round < 12; round += 1) {
      await worker.processPendingOnce();
      const open = (await opsOf(stackId)).filter((o) => ["queued", "running", "processing"].includes(o.status));
      if (open.length === 0) return;
    }
    throw new Error("the operation never settled");
  }

  async function running(): Promise<{ stackId: string; name: string }> {
    const name = `rep-${randomUUID().slice(0, 8)}`;
    const created = await h.call(h.a.token, "POST", path(), { templateVersionId: storage, name, deploy: false }, idem());
    expect(created.status, created.raw).toBe(201);
    const stackId = created.body.data.stackId as string;
    expect((await h.call(h.a.token, "POST", path(stackId, "/deploy"), {}, idem())).status).toBe(202);
    await drain(stackId);
    expect((await stackRow(stackId)).status).toBe("running");
    return { stackId, name };
  }

  /** Way (i): the operation's move to `processing` fails, so the worker cancels it and the stack keeps `deleting`. */
  async function deleteCancelledBeforeItStarts(): Promise<{ stackId: string; name: string }> {
    const { stackId, name } = await running();
    await refuse("test_refuse_processing", "operations", "NEW.status = 'processing' AND NEW.kind = 'stack.delete'");
    expect((await del(stackId, name)).status).toBe(202);
    await worker.processPendingOnce();
    await dropTriggers();
    expect((await lastDelete(stackId)).status).toBe("cancelled");
    expect((await stackRow(stackId)).status).toBe("deleting");
    return { stackId, name };
  }

  it("way (i): a delete cancelled before it started stays refused until the bound, then it is delete_failed and a new delete is accepted", async () => {
    const { stackId, name } = await deleteCancelledBeforeItStarts();
    // Nothing is in flight, yet the customer is refused: this is the state the issue describes.
    expect((await del(stackId, name)).status).toBe(409);

    // Written a moment ago: a request that is just being served looks the same, so it is left alone.
    const first = await passAt(clock + 61_000);
    expect(first.recoveryErrors).toBeUndefined();
    expect((await stackRow(stackId)).status).toBe("deleting");
    expect((await del(stackId, name)).status).toBe(409);

    await writtenBefore(stackId, clock + 61_000, 10 * MINUTE);
    expect((await passAt(clock + 61_000)).recoveryErrors).toBeUndefined();
    expect((await stackRow(stackId)).status).toBe("delete_failed");

    expect((await del(stackId, name)).status).toBe(202);
    await drain(stackId);
    expect((await stackRow(stackId)).status).toBe("deleted");
  }, 60_000);

  it("way (ii): a delete that failed for sure whose settlement was refused is parked unknown (#231), and recovery ends it delete_failed", async () => {
    const { stackId, name } = await running();
    sim.appStacks.failNextAppStackStep("remove", "engine_unavailable");
    await refuse("test_refuse_delete_failed", "app_stacks", "NEW.status = 'delete_failed'");
    expect((await del(stackId, name)).status).toBe(202);
    await drain(stackId);
    await dropTriggers();
    // The settlement that writes both was refused, so neither ended: the operation is in doubt, not told as refused (#231),
    // and it holds the application's lock until recovery reads the server. This used to leave it failed with the application
    // still deleting, which only the repair of busy applications could end.
    expect((await lastDelete(stackId)).status).toBe("unknown");
    expect((await stackRow(stackId)).status).toBe("deleting");
    expect((await del(stackId, name)).status).toBe(409);

    expect((await passAt(clock + 61_000)).recoveryErrors).toBeUndefined();
    expect((await lastDelete(stackId)).status).toBe("failed");
    expect((await stackRow(stackId)).status).toBe("delete_failed");
    expect((await del(stackId, name)).status).toBe(202);
    await drain(stackId);
    expect((await stackRow(stackId)).status).toBe("deleted");
  }, 60_000);

  it("calls the repair at most once a minute on the injected clock", async () => {
    const { stackId, name } = await deleteCancelledBeforeItStarts();
    const t0 = clock + 61_000;
    // Last written 4 min 45 s before t0: younger than the bound at t0, older than it 30 s later.
    await writtenBefore(stackId, t0, 4 * MINUTE + 45_000);

    await passAt(t0);
    expect((await stackRow(stackId)).status).toBe("deleting");
    await passAt(t0 + 30_000);
    expect((await stackRow(stackId)).status).toBe("deleting");
    await passAt(t0 + 61_000);
    expect((await stackRow(stackId)).status).toBe("delete_failed");
    expect((await del(stackId, name)).status).toBe(202);
    await drain(stackId);
  }, 60_000);

  it("a repair that fails is reported, waits its minute, and never stops the recovery of the operations in doubt", async () => {
    const orphan = await deleteCancelledBeforeItStarts();
    const inDoubt = await running();
    sim.appStacks.failNextAppStackStep("remove", "ambiguous_after");
    expect((await del(inDoubt.stackId, inDoubt.name)).status).toBe(202);
    await drain(inDoubt.stackId);
    await expireLease((await lastDelete(inDoubt.stackId)).id);

    const t0 = clock + 61_000;
    await writtenBefore(orphan.stackId, t0, 10 * MINUTE);
    await refuse("test_refuse_delete_failed", "app_stacks", "NEW.status = 'delete_failed'");
    const failed = await passAt(t0);
    expect(failed.recoveryErrors).toEqual([{ kind: "stack.repair", operationId: null, errorCode: "INTERNAL_ERROR" }]);
    expect(failed.convergedSucceeded).toBe(1);
    expect((await stackRow(inDoubt.stackId)).status).toBe("deleted");
    expect((await stackRow(orphan.stackId)).status).toBe("deleting");

    await dropTriggers();
    expect((await passAt(t0 + 30_000)).recoveryErrors).toBeUndefined();
    expect((await stackRow(orphan.stackId)).status).toBe("deleting");
    expect((await passAt(t0 + 61_000)).recoveryErrors).toBeUndefined();
    expect((await stackRow(orphan.stackId)).status).toBe("delete_failed");
  }, 60_000);

  it("leaves an application whose operation is parked as unknown to the recovery read, however old it is", async () => {
    const { stackId, name } = await running();
    sim.appStacks.failNextAppStackStep("remove", "ambiguous_after");
    expect((await del(stackId, name)).status).toBe(202);
    await drain(stackId);
    const op = await lastDelete(stackId);
    expect(op.status).toBe("unknown");

    // The read recovery needs is unavailable: the delete stays in doubt, locked, and the repair must not decide for it.
    await expireLease(op.id);
    sim.appStacks.failNextAppStackStep("status", "engine_unavailable");
    const at = clock + 61_000;
    await writtenBefore(stackId, at, 10 * MINUTE);
    const waiting = await passAt(at);
    expect(waiting.convergedFailed + waiting.convergedSucceeded).toBe(0);
    expect((await lastDelete(stackId)).status).toBe("unknown");
    expect((await stackRow(stackId)).status).toBe("deleting");

    // The next read answers: recovery settles it from what the engine holds, as it always did.
    const settled = await passAt(clock + 61_000);
    expect(settled.convergedSucceeded).toBe(1);
    expect((await stackRow(stackId)).status).toBe("deleted");
  }, 60_000);
});
