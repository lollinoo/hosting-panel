// #319: what a redeploy replaces is written into its outbox payload, under the same checks the enqueue runs.
import { createDatabaseClient, eq, outboxEvents, type DatabaseClient } from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readDeployReplaces, recordDeployReplaces, type DeployReplaces } from "../src/runtime/deploy-replaces.js";

const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
const ROW = "evt_replaces_1";
const BASE = { operationId: "op_1", kind: "service.deploy" };

const runtime: DeployReplaces = { change: "runtime", revisionId: "rev_old", wroteRevisionId: "rev_new", phpVersion: "8.3" };
const template = (templateParameters: Extract<DeployReplaces, { change: "template" }>["templateParameters"]): DeployReplaces => ({
  change: "template",
  revisionId: "rev_old",
  wroteRevisionId: "rev_new",
  templateVersionId: "tpv_1",
  templateParameters,
});

describe("recordDeployReplaces", () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
  });
  afterAll(async () => {
    await client.close();
  });

  const reset = async () => {
    await client.db.delete(outboxEvents);
    await client.db.insert(outboxEvents).values({ id: ROW, eventType: "operation.queued", aggregateType: "site", aggregateId: "site_1", payload: BASE });
  };
  const payload = async () => (await client.db.select().from(outboxEvents).where(eq(outboxEvents.id, ROW)))[0]!.payload as Record<string, unknown>;
  const record = (replaces: DeployReplaces) => recordDeployReplaces(client.db, { id: ROW, payload: BASE }, replaces);

  it("writes what the request replaces next to the rest of the payload", async () => {
    await reset();
    await record(runtime);
    expect(await payload()).toEqual({ ...BASE, replaces: runtime });
    expect(readDeployReplaces(await payload())).toEqual(runtime);
  });

  it("refuses a PEM block in the old template parameters, as the enqueue does, and leaves the payload as it was (#319)", async () => {
    await reset();
    const err = await record(template([{ key: "note", value: PEM }])).catch((e: unknown) => e as Error & { code?: string });
    expect(err).toMatchObject({ code: "VALIDATION_ERROR" });
    expect((err as Error).message).toContain("replaces.templateParameters[0].value");
    expect((err as Error).message).not.toContain("BEGIN CERTIFICATE");
    expect(await payload()).toEqual(BASE);
  });

  it("keeps writing ordinary template parameters", async () => {
    await reset();
    const replaces = template([{ key: "site_title", value: "Hotel Roma" }]);
    await record(replaces);
    expect(readDeployReplaces(await payload())).toEqual(replaces);
  });
});
