import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DEMO_IDS,
  auditEvents,
  createDatabaseClient,
  enqueueOperationTransactional,
  ensureWordpressTemplate,
  eq,
  operationSteps,
  operations,
  outboxEvents,
  seedPhase1Dataset,
  sql,
  transitionOperation,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { SiteBackupsApplier } from "../src/backups/site-backups-applier.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { SiteProvisioner } from "../src/runtime/site-provisioner.js";
import type { SiteDomainsApplier } from "../src/sites/site-domains-applier.js";
import type { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

// The recovery pass writes the outbox settle and its audit row in the transaction that ends the operation (#427): a row
// that cannot be written leaves the operation as it was, and the next pass ends it with the one row.
describe("the recovery pass ends an operation and writes its row together (#427)", () => {
  let dbClient: DatabaseClient;
  let sim: InMemoryDockerSimulatorAdapter;
  let worker: OutboxWorkerService;
  const siteId = DEMO_IDS.sites.acmeShop;
  let n = 0;

  const config: ControlPlaneRuntimeConfig = {
    oidcIssuer: "https://issuer.local",
    oidcAudience: "hosting-panel-api",
    enableDevOidc: true,
    runtimeBackend: "local-simulator",
    secretsMasterKey: randomBytes(32),
    jwtSigningKeyPem: null,
    autoProcessOutbox: false,
  };

  const workerWith = (hostAgent: HostAgentPort) =>
    new OutboxWorkerService(
      dbClient,
      sim,
      hostAgent,
      config,
      {} as unknown as SiteProvisioner,
      {} as unknown as SiteDomainsApplier,
      {} as unknown as SiteFilesApplier,
    );

  /** Makes the insert of one audit action fail, as a database that drops between the work and its record; null lifts it. */
  const refuseAuditRow = async (action: string | null) => {
    await dbClient.db.execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_refuse_audit ON audit_events"));
    if (action === null) return;
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_refuse_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(
      sql.raw("CREATE TRIGGER hp_test_refuse_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_refuse_audit()"),
    );
  };

  const opRow = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!;
  const stepStatuses = async (id: string) =>
    Object.fromEntries(
      (await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, id))).map((s) => [s.key, s.status]),
    );
  const eventStatuses = async (id: string) =>
    (await dbClient.db.select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'operationId' = ${id}`)).map((e) => e.status);
  const rows = async (id: string, prefix: string) =>
    (await dbClient.db.select().from(auditEvents).where(eq(auditEvents.targetId, id))).filter((r) => r.action.startsWith(prefix));

  const STEPS = [
    { key: "validate_spec", label: "Check the request" },
    { key: "dispatch_ipc", label: "Apply the change" },
    { key: "reconcile_state", label: "Check the site" },
  ];

  /** An operation left in doubt as the sweep leaves it: unknown, its outbox event still processing. */
  async function parked(kind: "site.files.archive" | "site.backups.prune") {
    n += 1;
    const { operation } = await enqueueOperationTransactional(dbClient.db, {
      organizationId: DEMO_IDS.organizations.acme,
      kind,
      resourceType: "site",
      resourceId: siteId,
      lockKey: `site:${siteId}`,
      idempotencyKey: `recovery-rows-${String(n)}`,
      outboxPayload: {},
      steps: STEPS,
    });
    await dbClient.db.update(operations).set({ status: "unknown", leaseExpiresAt: null }).where(eq(operations.id, operation.id));
    await dbClient.db.update(operationSteps).set({ status: "unknown" }).where(eq(operationSteps.operationId, operation.id));
    await dbClient.db
      .update(outboxEvents)
      .set({ status: "processing" })
      .where(sql`${outboxEvents.payload}->>'operationId' = ${operation.id}`);
    return operation;
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await ensureWordpressTemplate(dbClient.db);
    await seedPhase1Dataset(dbClient.db, config.secretsMasterKey);
    sim = new InMemoryDockerSimulatorAdapter();
    worker = workerWith({} as unknown as HostAgentPort);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await refuseAuditRow(null);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  it("an interrupted operation is failed with its steps, its outbox event and its row, or with none of them", async () => {
    const op = await parked("site.files.archive");

    await refuseAuditRow("operation.recovered.failed");
    const failed = await worker.recoverUnknownOperations();
    expect(failed.recoveryErrors?.map((e) => e.operationId)).toEqual([op.id]);
    expect(await opRow(op.id)).toMatchObject({ status: "unknown" });
    expect(await stepStatuses(op.id)).toEqual({ validate_spec: "unknown", dispatch_ipc: "unknown", reconcile_state: "unknown" });
    expect(await eventStatuses(op.id)).toEqual(["processing"]);
    expect(await rows(op.id, "operation.recovered")).toHaveLength(0);

    await refuseAuditRow(null);
    const second = await worker.recoverUnknownOperations();
    expect(second.recoveryErrors).toBeUndefined();
    expect(await opRow(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
    expect(Object.values(await stepStatuses(op.id))).toEqual(["failed", "failed", "failed"]);
    expect(await eventStatuses(op.id)).toEqual(["failed"]);
    const written = await rows(op.id, "operation.recovered");
    expect(written.map((r) => r.action)).toEqual(["operation.recovered.failed"]);
    expect(written[0]!.details).toMatchObject({ kind: "site.files.archive", errorCode: "OPERATION_INTERRUPTED" });
  });

  it("an operation whose settle goes through settleOperation gets its row in that transaction, or stays unknown", async () => {
    const op = await parked("site.backups.prune");

    await refuseAuditRow("operation.recovered.succeeded");
    const failed = await worker.recoverUnknownOperations();
    expect(failed.recoveryErrors?.map((e) => e.operationId)).toEqual([op.id]);
    expect(await opRow(op.id)).toMatchObject({ status: "unknown" });
    expect(await eventStatuses(op.id)).toEqual(["processing"]);
    expect(await rows(op.id, "operation.recovered")).toHaveLength(0);

    await refuseAuditRow(null);
    const second = await worker.recoverUnknownOperations();
    expect(second.recoveryErrors).toBeUndefined();
    expect(second.convergedSucceeded).toBe(1);
    expect(await opRow(op.id)).toMatchObject({ status: "succeeded" });
    expect(await eventStatuses(op.id)).toEqual(["published"]);
    expect((await rows(op.id, "operation.recovered")).map((r) => r.action)).toEqual(["operation.recovered.succeeded"]);
  });

  it("a recovery that ended the operation by a path no one hooked still gets its outbox settle and its row (the floor)", async () => {
    const op = await parked("site.backups.prune");
    const recover = vi.spyOn(SiteBackupsApplier.prototype, "recover").mockImplementation(async (ref) => {
      // Ends the operation as an applier written before the hook would: no settleOperation, no finish.
      await transitionOperation(dbClient.db, ref.id, "failed", { errorCode: "OPERATION_INTERRUPTED", errorMessage: "Stopped by the test" });
      return "settled";
    });

    const pass = await worker.recoverUnknownOperations();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(pass.recoveryErrors).toBeUndefined();
    expect(pass.convergedFailed).toBe(1);
    expect(await opRow(op.id)).toMatchObject({ status: "failed" });
    expect(await eventStatuses(op.id)).toEqual(["failed"]);
    const written = await rows(op.id, "operation.recovered");
    expect(written.map((r) => r.action)).toEqual(["operation.recovered.failed"]);
    expect(written[0]!.details).toMatchObject({ errorCode: "OPERATION_INTERRUPTED", reason: "Stopped by the test" });
  });

  it("an answer lost mid-dispatch parks the operation unknown with its row, or leaves it as it was", async () => {
    const said = "The host-agent answer was lost after the command was sent";
    const during: { status?: string; steps?: Record<string, string> } = {};
    let operationId = "";
    const hostWorker = workerWith({
      isRuntimeAvailable: true,
      executeMaintenance: async () => {
        during.status = (await opRow(operationId)).status;
        during.steps = await stepStatuses(operationId);
        throw Object.assign(new Error(said), { code: "OPERATION_AMBIGUOUS", ambiguousOutcome: true });
      },
    } as unknown as HostAgentPort);
    const { operation } = await enqueueOperationTransactional(dbClient.db, {
      organizationId: DEMO_IDS.organizations.acme,
      kind: "host.maintenance",
      resourceType: "host",
      resourceId: DEMO_IDS.hosts.free,
      lockKey: `host:${DEMO_IDS.hosts.free}`,
      idempotencyKey: "recovery-rows-host-lost-answer",
      outboxPayload: { hostAction: "refresh_host_inventory" },
      steps: STEPS,
    });
    operationId = operation.id;

    await refuseAuditRow("operation.ambiguous");
    await expect(hostWorker.processPendingOnce()).rejects.toThrow();

    // Nothing of the move to unknown is left: the operation, its running step and its event are as the dispatch had them.
    expect(during.status).not.toBe("unknown");
    expect(await opRow(operation.id)).toMatchObject({ status: during.status });
    expect(await stepStatuses(operation.id)).toEqual(during.steps);
    expect(await eventStatuses(operation.id)).toEqual(["processing"]);
    expect(await rows(operation.id, "operation.ambiguous")).toHaveLength(0);

    // Its lease runs out and the sweep takes it as it takes any operation of a worker that is gone.
    await dbClient.db.update(operations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(operations.id, operation.id));
    await refuseAuditRow(null);
    const pass = await worker.recoverUnknownOperations();
    expect(pass.recoveryErrors).toBeUndefined();
    expect(await opRow(operation.id)).toMatchObject({ status: "failed" });
    expect(await eventStatuses(operation.id)).toEqual(["failed"]);
    expect((await rows(operation.id, "operation.recovered")).map((r) => r.action)).toEqual(["operation.recovered.failed"]);
  });

  it("an answer lost mid-dispatch writes the move to unknown, the event and operation.ambiguous together", async () => {
    const said = "The host-agent answer was lost after the command was sent";
    const hostWorker = workerWith({
      isRuntimeAvailable: true,
      executeMaintenance: async () => {
        throw Object.assign(new Error(said), { code: "OPERATION_AMBIGUOUS", ambiguousOutcome: true });
      },
    } as unknown as HostAgentPort);
    const { operation } = await enqueueOperationTransactional(dbClient.db, {
      organizationId: DEMO_IDS.organizations.acme,
      kind: "host.maintenance",
      resourceType: "host",
      resourceId: DEMO_IDS.hosts.free,
      lockKey: `host:${DEMO_IDS.hosts.free}`,
      idempotencyKey: "recovery-rows-host-lost-answer-ok",
      outboxPayload: { hostAction: "refresh_host_inventory" },
      steps: STEPS,
    });
    // The first test's operation holds the host lock until it ends; it is over by now.
    await hostWorker.processPendingOnce();

    expect(await opRow(operation.id)).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS", errorMessage: said });
    expect(await eventStatuses(operation.id)).toEqual(["failed"]);
    const written = await rows(operation.id, "operation.ambiguous");
    expect(written).toHaveLength(1);
    expect(written[0]!.details).toMatchObject({ kind: "host.maintenance", errorCode: "OPERATION_AMBIGUOUS", reason: said });
  });
});
