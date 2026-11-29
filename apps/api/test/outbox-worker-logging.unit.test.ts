import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationKind } from "@hosting-panel/contracts";
import {
  DEMO_IDS,
  createDatabaseClient,
  enqueueOperationTransactional,
  eq,
  operations,
  outboxEvents,
  seedPhase1Dataset,
  settleOperation,
  sql,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import type { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import type { AppStackTaskRuntime } from "../src/app-stacks/app-stack-task-runtime.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { SiteProvisioner } from "../src/runtime/site-provisioner.js";
import type { SiteDomainsApplier } from "../src/sites/site-domains-applier.js";
import type { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

// #233: a recovery that throws, and a pass that throws as a whole, leave one line in the journal (the API runs with
// Nest's logger off): the event, the kind, the operation and the code, never the message of the error.

// Everything an error of the executor can carry and a line of the journal must not.
const LEAK = "docker id 9f2c41ab77d0 at /srv/hp/apps/stk_secret/data with token hunter2";
const coded = (code: string) => Object.assign(new Error(LEAK), { code });

describe("the outbox worker says why a recovery or a pass failed (#233)", () => {
  let dbClient: DatabaseClient;
  let worker: OutboxWorkerService;
  let warn: ReturnType<typeof vi.spyOn>;
  const runtime = { apply: vi.fn(), recover: vi.fn() };
  const taskRuntime = { apply: vi.fn(), recover: vi.fn() };
  const org = DEMO_IDS.organizations.acme;
  const config: ControlPlaneRuntimeConfig = {
    oidcIssuer: "https://issuer.local",
    oidcAudience: "hosting-panel-api",
    enableDevOidc: true,
    runtimeBackend: "local-simulator",
    secretsMasterKey: randomBytes(32),
    jwtSigningKeyPem: null,
    autoProcessOutbox: false,
    outboxPollIntervalMs: 1_000,
  };

  const build = () =>
    new OutboxWorkerService(
      dbClient,
      new InMemoryDockerSimulatorAdapter(),
      {} as unknown as HostAgentPort,
      config,
      {} as unknown as SiteProvisioner,
      {} as unknown as SiteDomainsApplier,
      {} as unknown as SiteFilesApplier,
      undefined,
      undefined,
      undefined,
      runtime as unknown as AppStackRuntime,
      taskRuntime as unknown as AppStackTaskRuntime,
    );

  /** A stack operation in doubt: unknown, its outbox row parked, as the worker leaves one. */
  async function parkedStackOperation(kind: OperationKind = "stack.restart") {
    const stackId = randomUUID();
    const { operation } = await enqueueOperationTransactional(dbClient.db, {
      organizationId: org,
      kind,
      resourceType: "stack",
      resourceId: stackId,
      lockKey: `stack:${stackId}`,
      idempotencyKey: `log-${randomUUID()}`,
      outboxPayload: { stackId },
      steps: [{ key: "validate", label: "Check the request" }],
    });
    await dbClient.db.update(operations).set({ status: "unknown", leaseExpiresAt: null }).where(eq(operations.id, operation.id));
    await dbClient.db.update(outboxEvents).set({ status: "processing" }).where(sql`${outboxEvents.payload}->>'operationId' = ${operation.id}`);
    return operation;
  }

  /** Every line of the journal this test wrote, parsed; a line that is not JSON would fail the test that reads it. */
  const lines = (event: string): Record<string, unknown>[] =>
    warn.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => line.includes(`"event":"${event}"`))
      .map((line: string) => JSON.parse(line) as Record<string, unknown>);
  const raw = () => warn.mock.calls.map((call: unknown[]) => call.map(String).join(" ")).join("\n");

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db, config.secretsMasterKey);
  }, 120_000);

  afterAll(async () => {
    await dbClient.close();
  });

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    runtime.recover.mockReset();
    worker = build();
  });

  afterEach(async () => {
    await worker.stop();
    warn.mockRestore();
    vi.useRealTimers();
    // What stays unknown here would be read by the next test's pass.
    const left = await dbClient.db.select({ id: operations.id }).from(operations).where(eq(operations.status, "unknown"));
    for (const { id } of left) await settleOperation(dbClient.db, id, { status: "failed", errorCode: "OPERATION_INTERRUPTED", errorMessage: "closed by the test" });
  });

  it("a recovery that throws leaves one line with the kind, the operation and the code, and no text of the error", async () => {
    const op = await parkedStackOperation();
    runtime.recover.mockRejectedValue(coded("DOCKER_ENGINE_UNAVAILABLE"));

    const result = await worker.recoverUnknownOperations();

    expect(result.recoveryErrors).toEqual([{ kind: "stack.restart", operationId: op.id, errorCode: "DOCKER_ENGINE_UNAVAILABLE" }]);
    expect(lines("operation_recovery_failed")).toEqual([
      { event: "operation_recovery_failed", kind: "stack.restart", operationId: op.id, code: "DOCKER_ENGINE_UNAVAILABLE" },
    ]);
    for (const text of ["docker id", "9f2c41ab77d0", "/srv/hp", "hunter2", "stk_secret"]) expect(raw()).not.toContain(text);
  });

  it("an error that carries no known code is logged as INTERNAL_ERROR, still without its text", async () => {
    const op = await parkedStackOperation("stack.delete");
    runtime.recover.mockRejectedValue(new Error(LEAK));

    await worker.recoverUnknownOperations();

    expect(lines("operation_recovery_failed")).toEqual([
      { event: "operation_recovery_failed", kind: "stack.delete", operationId: op.id, code: "INTERNAL_ERROR" },
    ]);
    expect(raw()).not.toContain("hunter2");
  });

  it("a second pass that fails the same way adds no line, whether or not the pass read an answer in between", async () => {
    await parkedStackOperation();
    runtime.recover.mockRejectedValue(coded("DOCKER_ENGINE_UNAVAILABLE"));
    await worker.recoverUnknownOperations();
    await worker.recoverUnknownOperations();
    expect(lines("operation_recovery_failed")).toHaveLength(1);

    // A pass that waits (no throw) leaves the operation unknown: it is still the same trouble when the throw comes back.
    runtime.recover.mockResolvedValueOnce("pending");
    await worker.recoverUnknownOperations();
    runtime.recover.mockRejectedValue(coded("DOCKER_ENGINE_UNAVAILABLE"));
    await worker.recoverUnknownOperations();

    expect(lines("operation_recovery_failed")).toHaveLength(1);
  });

  it("the same operation failing with another code adds one line, and each operation has its own", async () => {
    const first = await parkedStackOperation();
    runtime.recover.mockRejectedValue(coded("DOCKER_ENGINE_UNAVAILABLE"));
    await worker.recoverUnknownOperations();

    runtime.recover.mockRejectedValue(coded("RESOURCE_LOCKED"));
    await worker.recoverUnknownOperations();

    expect(lines("operation_recovery_failed").map((l) => [l.operationId, l.code])).toEqual([
      [first.id, "DOCKER_ENGINE_UNAVAILABLE"],
      [first.id, "RESOURCE_LOCKED"],
    ]);

    const second = await parkedStackOperation("stack.deploy");
    await worker.recoverUnknownOperations();

    // The first keeps its code and says nothing again; the new one is told once.
    expect(lines("operation_recovery_failed").slice(2).map((l) => [l.kind, l.operationId, l.code])).toEqual([
      ["stack.deploy", second.id, "RESOURCE_LOCKED"],
    ]);
  });

  it("an operation that settled is forgotten: nothing of it stays in the worker and nothing is said when others fail", async () => {
    const settled = await parkedStackOperation();
    const stays = await parkedStackOperation("stack.stop");
    runtime.recover.mockRejectedValue(coded("DOCKER_ENGINE_UNAVAILABLE"));
    await worker.recoverUnknownOperations();
    expect(lines("operation_recovery_failed")).toHaveLength(2);

    await settleOperation(dbClient.db, settled.id, { status: "failed", errorCode: "OPERATION_INTERRUPTED", errorMessage: "closed by the test" });
    await worker.recoverUnknownOperations();

    expect(lines("operation_recovery_failed")).toHaveLength(2);
    expect(runtime.recover.mock.calls.at(-1)?.[0]).toMatchObject({ id: stays.id });
  });

  it("a pass that throws as a whole leaves one outbox_pass_failed line per pass and code, and the loop goes on", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const recovery = vi.spyOn(worker, "recoverUnknownOperations").mockRejectedValue(coded("INTERNAL_ERROR"));
    const pending = vi.spyOn(worker, "processPendingOnce").mockRejectedValue(coded("DOCKER_ENGINE_UNAVAILABLE"));

    worker.startBackgroundLoop();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(lines("outbox_pass_failed")).toEqual([
      { event: "outbox_pass_failed", pass: "recovery", code: "INTERNAL_ERROR" },
      { event: "outbox_pass_failed", pass: "pending", code: "DOCKER_ENGINE_UNAVAILABLE" },
    ]);

    // The loop is still running: the next ticks call both passes again, with the same failure and no new line.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(recovery).toHaveBeenCalledTimes(3);
    expect(pending).toHaveBeenCalledTimes(3);
    expect(lines("outbox_pass_failed")).toHaveLength(2);

    // A pass that works says it is over: the same failure later is told again; another code is told at once.
    recovery.mockResolvedValueOnce({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 });
    pending.mockRejectedValue(coded("RESOURCE_LOCKED"));
    await vi.advanceTimersByTimeAsync(1_000);
    recovery.mockRejectedValue(coded("INTERNAL_ERROR"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(lines("outbox_pass_failed").slice(2)).toEqual([
      { event: "outbox_pass_failed", pass: "pending", code: "RESOURCE_LOCKED" },
      { event: "outbox_pass_failed", pass: "recovery", code: "INTERNAL_ERROR" },
    ]);
    for (const text of ["docker id", "9f2c41ab77d0", "/srv/hp", "hunter2"]) expect(raw()).not.toContain(text);
  });

  it("the recovery at boot reports a failure of the whole pass the same way", () => {
    worker.reportPassFailure("recovery", coded("DOCKER_ENGINE_UNAVAILABLE"));
    worker.reportPassFailure("recovery", coded("DOCKER_ENGINE_UNAVAILABLE"));

    expect(lines("outbox_pass_failed")).toEqual([{ event: "outbox_pass_failed", pass: "recovery", code: "DOCKER_ENGINE_UNAVAILABLE" }]);
    expect(raw()).not.toContain("hunter2");
  });
});
