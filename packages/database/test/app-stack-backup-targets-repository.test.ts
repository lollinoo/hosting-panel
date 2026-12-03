import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AppStackBackupRepositoryError,
  BackupTargetsRepositoryError,
  appStackBackupTargets,
  appStackDeployments,
  appStacks,
  archiveBackupTarget,
  backupTargets,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  deleteBackupTargetIfUnreferenced,
  enqueueAppStackBackupTransactional,
  eq,
  getAppStackTargetIds,
  getPolicy,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertS3Target,
  listAppStackBackupCopies,
  newAppEntityId,
  operations,
  organizations,
  platformInstallations,
  repointPolicyTarget,
  resolveAppStackBackupTargets,
  setAppStackTargets,
  setAppStackVolumeStatusTransactional,
  setPolicyTargets,
  sql,
  updateAppStackDeploymentTransactional,
  updateAppTemplate,
  type AppStackRow,
  type DatabaseClient,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "../src/index.js";

// The destinations an administrator chose for one application (ADR-0038 K13, issue #62): the table, the resolver that
// reads it, and what archiving, deleting and moving a destination does to a choice.
const ORG = "org_bt62";
const ALLOC = "alloc_bt62";
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
const KEY = "b".repeat(64);

function revisionFor(stack: { id: string; organizationId: string; templateVersionId: string }): NewAppStackRevision {
  const revisionId = newAppEntityId("srev");
  const planHash = hex(revisionId);
  return {
    revisionId,
    templateVersionId: stack.templateVersionId,
    plan: {
      schemaVersion: 1,
      stackId: stack.id,
      organizationId: stack.organizationId,
      hostAllocationId: ALLOC,
      templateVersionId: stack.templateVersionId,
      revisionId,
      planHash,
      components: [{ key: "web", resources: { cpuMilli: 250, memoryBytes: "134217728" } }],
      volumes: [{ key: "data" }],
      ingress: [{ componentKey: "web", port: 8080 }],
    },
    planHash,
    componentKeys: ["web"],
    volumeKeys: ["data"],
    cpuMilli: 250,
    memoryBytes: 134217728,
    parameters: [{ parameterKey: "title", value: "Hello" }],
  };
}

describe("@hosting-panel/database — the backup destinations chosen for one application", () => {
  let client: DatabaseClient;
  const db = (): HostingPanelDatabase => client.db;
  let counter = 0;
  let versionId = "";
  let policyId = "";
  // The one local destination is the default's, and no test changes it. A test that archives, switches off or deletes a
  // destination takes its own, made here: S3 ones, since a server holds one local destination only.
  let DEFAULT = "";
  let SECOND = "";
  let THIRD = "";
  let FOURTH = "";

  async function s3(name: string): Promise<string> {
    return (
      await insertS3Target(db(), KEY, {
        name,
        endpoint: "https://s3.bt62.example",
        region: "eu-1",
        bucket: "bt62",
        prefix: `${name}-${String((counter += 1))}`,
        accessKeyId: "key",
        secretAccessKey: "secret",
        customerSelectable: false,
        actorId: null,
      })
    ).id;
  }

  async function installed(): Promise<AppStackRow> {
    counter += 1;
    const stackId = newAppEntityId("stk");
    const created = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      name: `Chosen ${String(counter)}`,
      createdBy: null,
      idempotencyKey: `bt62-create-${String(counter)}`,
      requestHash: hex(`create ${String(counter)}`),
      deploy: revisionFor({ id: stackId, organizationId: ORG, templateVersionId: versionId }),
    });
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.resourceId, stackId));
    await setAppStackVolumeStatusTransactional(db(), { organizationId: ORG, stackId, volumeKeys: ["data"], status: "present" });
    const [row] = await db()
      .update(appStacks)
      .set({ status: "running", appliedRevisionId: created.stack.desiredRevisionId })
      .where(eq(appStacks.id, stackId))
      .returning();
    return row!;
  }

  function backupOf(stack: AppStackRow) {
    counter += 1;
    return enqueueAppStackBackupTransactional(db(), {
      organizationId: stack.organizationId,
      stackId: stack.id,
      kind: "stack.backup",
      sourceBackupId: null,
      requestedByUserId: null,
      idempotencyKey: `bt62-${String(counter)}`,
      requestHash: hex(`request ${String(counter)}`),
      limited: false,
    });
  }

  /** The settle of the delete of an application, which is the only thing that sets `deleted_at`. */
  async function settleDelete(stack: AppStackRow): Promise<void> {
    const [deployment] = await db().select().from(appStackDeployments).where(eq(appStackDeployments.stackId, stack.id));
    await db().update(appStacks).set({ status: "deleting" }).where(eq(appStacks.id, stack.id));
    await updateAppStackDeploymentTransactional(db(), {
      organizationId: stack.organizationId,
      stackId: stack.id,
      deploymentId: deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "deleted",
    });
  }

  const ids = async (stackId: string) => (await resolveAppStackBackupTargets(db(), stackId)).map((t) => t.targetId);
  const ownRows = (stackId: string) => db().select().from(appStackBackupTargets).where(eq(appStackBackupTargets.stackId, stackId));

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await db().insert(platformInstallations).values({ id: "pin_bt62", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_bt62",
      platformInstallationId: "pin_bt62",
      name: "bt62-host",
      hostname: "panel.bt62.example",
      ipv4Address: "10.0.0.62",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values({ id: ORG, platformInstallationId: "pin_bt62", name: ORG, slug: "org-bt62" });
    await db().insert(hostAllocations).values({ id: ALLOC, hostId: "hst_bt62", organizationId: ORG, status: "active" });
    const template = await createAppTemplate(db(), {
      slug: "bt62-alpha",
      name: "bt62-alpha",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: "source bt62", specVersion: 1, compiledSchema: {}, specHash: hex("bt62") },
    });
    await updateAppTemplate(db(), { templateId: template.template.id, enabled: true });
    versionId = template.version.id;
    policyId = (await getPolicy(db(), "default_site")).id;
    DEFAULT = (await insertLocalTarget(db(), { name: "Local", customerSelectable: false, actorId: null })).id;
  }, 120_000);

  beforeEach(async () => {
    await db().delete(appStackBackupTargets);
    [SECOND, THIRD, FOURTH] = [await s3("second"), await s3("third"), await s3("fourth")];
    await setPolicyTargets(db(), policyId, [DEFAULT]);
    await db().update(operations).set({ status: "succeeded" }).where(sql`${operations.status} IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown')`);
  });

  afterAll(async () => {
    await client.close();
  });

  describe("the resolver", () => {
    it("an application with no choice has the usable destinations of default_site, as before", async () => {
      const stack = await installed();
      expect(await getAppStackTargetIds(db(), stack.id)).toBeNull();
      expect(await resolveAppStackBackupTargets(db(), stack.id)).toEqual([{ targetId: DEFAULT, kind: "local", priority: 1, required: true }]);
    });

    it("a choice is read in priority order and replaces the default, not adds to it", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [THIRD, SECOND]);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([THIRD, SECOND]);
      expect(await resolveAppStackBackupTargets(db(), stack.id)).toEqual([
        { targetId: THIRD, kind: "s3", priority: 1, required: true },
        { targetId: SECOND, kind: "s3", priority: 2, required: true },
      ]);
      // The choice of one application is not another's.
      const other = await installed();
      expect(await ids(other.id)).toEqual([DEFAULT]);
    });

    it("a choice made again replaces the old one, and null gives the default back", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND, THIRD]);
      await setAppStackTargets(db(), stack.id, [THIRD, FOURTH]);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([THIRD, FOURTH]);
      await setAppStackTargets(db(), stack.id, [FOURTH]);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([FOURTH]);
      await setAppStackTargets(db(), stack.id, null);
      expect(await getAppStackTargetIds(db(), stack.id)).toBeNull();
      expect(await ownRows(stack.id)).toEqual([]);
      expect(await ids(stack.id)).toEqual([DEFAULT]);
      // Nothing to clear is not an error.
      await setAppStackTargets(db(), stack.id, null);
    });

    it("a destination the choice holds that is not usable is left out, and a choice with none usable gives none: never default_site", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND, THIRD]);
      await db().update(backupTargets).set({ enabled: false }).where(eq(backupTargets.id, SECOND));
      expect(await ids(stack.id)).toEqual([THIRD]);
      expect((await resolveAppStackBackupTargets(db(), stack.id))[0]!.priority).toBe(2);
      await db().update(backupTargets).set({ enabled: false }).where(eq(backupTargets.id, THIRD));
      expect(await ids(stack.id)).toEqual([]);
      // The choice is still there, and the default is still usable.
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([SECOND, THIRD]);
      expect(await ids((await installed()).id)).toEqual([DEFAULT]);
    });
  });

  describe("making a choice", () => {
    it("takes one or two distinct destinations that exist and are not archived", async () => {
      const stack = await installed();
      const refused = async (value: string[]) => setAppStackTargets(db(), stack.id, value).then(() => null, (err: unknown) => err);
      expect(await refused([])).toMatchObject({ code: "VALIDATION_ERROR", reason: "no_targets" });
      expect(await refused([SECOND, THIRD, FOURTH])).toMatchObject({ code: "VALIDATION_ERROR", reason: "too_many_targets" });
      expect(await refused([SECOND, SECOND])).toMatchObject({ code: "VALIDATION_ERROR", reason: "duplicate_targets" });
      expect(await refused(["bkt_missing"])).toBeInstanceOf(BackupTargetsRepositoryError);
      expect(await refused(["bkt_missing"])).toMatchObject({ code: "NOT_FOUND", reason: "target_not_found" });
      await archiveBackupTarget(db(), THIRD);
      expect(await refused([SECOND, THIRD])).toMatchObject({ code: "NOT_FOUND", reason: "target_not_found" });
      // Nothing was written by the refusals.
      expect(await getAppStackTargetIds(db(), stack.id)).toBeNull();
    });

    it("a refused choice keeps the one the application had", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND]);
      await expect(setAppStackTargets(db(), stack.id, [THIRD, "bkt_missing"])).rejects.toBeInstanceOf(BackupTargetsRepositoryError);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([SECOND]);
    });

    it("an application that is deleted, or does not exist, takes no choice", async () => {
      const stack = await installed();
      await settleDelete(stack);
      await expect(setAppStackTargets(db(), stack.id, [SECOND])).rejects.toMatchObject({ code: "NOT_FOUND", reason: "stack_not_found" });
      await expect(setAppStackTargets(db(), "stk_missing", null)).rejects.toMatchObject({ code: "NOT_FOUND", reason: "stack_not_found" });
      expect(await ownRows(stack.id)).toEqual([]);
    });

    it("takes the lock of the application's row before it reads or writes anything: two saves at once wait for each other", async () => {
      const stack = await installed();
      const statements: string[] = [];
      await db().transaction(async (tx) => {
        // The database of these tests holds one connection, so two saves cannot overlap here: the order of the statements is what is pinned.
        const session = (tx as unknown as { session: { prepareQuery: (query: { sql: string }, ...rest: unknown[]) => unknown } }).session;
        const prepare = session.prepareQuery.bind(session);
        session.prepareQuery = (query, ...rest) => {
          statements.push(query.sql);
          return prepare(query, ...rest);
        };
        await setAppStackTargets(tx, stack.id, [SECOND, THIRD]);
      });
      expect(statements[0]).toMatch(/from "app_stacks" where .* for update/);
      const firstWrite = statements.findIndex((sql) => /^(delete|insert)/.test(sql));
      expect(firstWrite).toBeGreaterThan(0);
      expect(statements.slice(0, firstWrite).filter((sql) => / for update/.test(sql))).toHaveLength(1);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([SECOND, THIRD]);
    });

    it("a destination that is switched off may be chosen: it is unusable until it is switched on", async () => {
      const stack = await installed();
      await db().update(backupTargets).set({ enabled: false }).where(eq(backupTargets.id, SECOND));
      await setAppStackTargets(db(), stack.id, [SECOND]);
      expect(await ids(stack.id)).toEqual([]);
      await db().update(backupTargets).set({ enabled: true }).where(eq(backupTargets.id, SECOND));
      expect(await ids(stack.id)).toEqual([SECOND]);
    });
  });

  describe("a destination that is archived, deleted or moved", () => {
    it("archiving a chosen destination keeps the choice, and the application has no destination: the next backup is refused", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND]);
      await archiveBackupTarget(db(), SECOND);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([SECOND]);
      expect(await ids(stack.id)).toEqual([]);
      await expect(backupOf(stack)).rejects.toMatchObject({ code: "NO_DESTINATION" });
      await expect(backupOf(stack)).rejects.toBeInstanceOf(AppStackBackupRepositoryError);
      // Another application, with no choice, is saved where it always was.
      const written = await backupOf(await installed());
      const copies = (await listAppStackBackupCopies(db(), [written.backup.id])).get(written.backup.id) ?? [];
      expect(copies.map((copy) => copy.targetId)).toEqual([DEFAULT]);
    });

    it("archiving a destination one application chose leaves the choice of the others, and a choice of two keeps the usable one", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND, THIRD]);
      await archiveBackupTarget(db(), SECOND);
      expect(await getAppStackTargetIds(db(), stack.id)).toEqual([SECOND, THIRD]);
      expect(await ids(stack.id)).toEqual([THIRD]);
    });

    it("a destination an application chooses is in use, so it is not deleted; once the choice is gone it is", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [FOURTH]);
      expect(await deleteBackupTargetIfUnreferenced(db(), FOURTH)).toBe("in_use");
      // Archived too: the choice still names it.
      await archiveBackupTarget(db(), FOURTH);
      expect(await deleteBackupTargetIfUnreferenced(db(), FOURTH)).toBe("in_use");
      await setAppStackTargets(db(), stack.id, null);
      expect(await deleteBackupTargetIfUnreferenced(db(), FOURTH)).toBe("deleted");
    });

    it("removing the row of the application (a customer removed) takes the choice with it", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND, THIRD]);
      await db().execute(sql`DELETE FROM app_stacks WHERE id = ${stack.id}`);
      expect(await ownRows(stack.id)).toEqual([]);
      expect(await deleteBackupTargetIfUnreferenced(db(), SECOND)).toBe("deleted");
    });

    it("the delete of an application takes the choice with it, in the transaction that sets deleted_at", async () => {
      const stack = await installed();
      const other = await installed();
      await setAppStackTargets(db(), stack.id, [SECOND, THIRD]);
      await setAppStackTargets(db(), other.id, [THIRD]);
      expect(await deleteBackupTargetIfUnreferenced(db(), SECOND)).toBe("in_use");
      await settleDelete(stack);
      const [row] = await db().select().from(appStacks).where(eq(appStacks.id, stack.id));
      expect(row!.deletedAt).not.toBeNull();
      expect(await ownRows(stack.id)).toEqual([]);
      // The destination is free again, and the choice of an application that is still there is left alone.
      expect(await deleteBackupTargetIfUnreferenced(db(), SECOND)).toBe("deleted");
      expect(await deleteBackupTargetIfUnreferenced(db(), THIRD)).toBe("in_use");
      expect(await getAppStackTargetIds(db(), other.id)).toEqual([THIRD]);
    });

    it("a choice that a delete left behind, before the delete took it away, does not keep a destination", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [FOURTH]);
      // The state a release before this one left: the application is deleted, its choice is still stored.
      await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, stack.id));
      expect(await ownRows(stack.id)).toHaveLength(1);
      expect(await deleteBackupTargetIfUnreferenced(db(), FOURTH)).toBe("deleted");
      expect(await ownRows(stack.id)).toEqual([]);
    });

    it("moving a destination to another (the legacy location swap) moves the choices that name it", async () => {
      const first = await installed();
      const second = await installed();
      await setAppStackTargets(db(), first.id, [SECOND, THIRD]);
      await setAppStackTargets(db(), second.id, [SECOND, FOURTH]);
      await repointPolicyTarget(db(), SECOND, FOURTH);
      // The choice that already held the destination just drops the source; the other follows it, in its place.
      expect(await getAppStackTargetIds(db(), first.id)).toEqual([FOURTH, THIRD]);
      expect(await getAppStackTargetIds(db(), second.id)).toEqual([FOURTH]);
    });
  });

  describe("a backup follows the choice", () => {
    it("the copies of a backup are written to the destinations of the application, in their order", async () => {
      const stack = await installed();
      await setAppStackTargets(db(), stack.id, [THIRD, SECOND]);
      const written = await backupOf(stack);
      const copies = (await listAppStackBackupCopies(db(), [written.backup.id])).get(written.backup.id) ?? [];
      expect(copies.map((copy) => [copy.targetId, copy.priority])).toEqual([
        [THIRD, 1],
        [SECOND, 2],
      ]);
    });
  });
});
