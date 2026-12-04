import { createHash } from "node:crypto";
import {
  APP_STACK_BUSY_STATUSES,
  APP_STACK_ENQUEUE_TRANSITIONS,
  APP_STACK_STEPS_BY_KIND,
  canTransitionAppStack,
  type AppStackComponentHealth,
  type AppStackOperationKind,
  type AppStackStatus,
} from "@hosting-panel/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addAppStackDomainsTransactional,
  addAppTemplateVersion,
  archiveAppTemplate,
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStackLinks,
  appStackParameters,
  appStackRevisions,
  appStacks,
  appStackSecrets,
  appStackVolumes,
  AppStackRepositoryError,
  createAppStackLinkTransactional,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  enqueueAppStackOperationTransactional,
  eq,
  findAppStackAllocation,
  getAppStack,
  getAppStackDeployment,
  getAppStackRevision,
  hostAllocations,
  hosts,
  listAppStackComponents,
  listAppStackDeployments,
  listAppStackDomains,
  listAppStackLinksOfProvider,
  listAppStackParameters,
  listAppStackRevisions,
  listAppStacks,
  listAppStacksByStatus,
  listAppStackVolumes,
  listLargeAppStackWritableLayers,
  markAppStackLinkRemoving,
  newAppEntityId,
  operations,
  operationSteps,
  outboxEvents,
  organizations,
  platformInstallations,
  recordAppStackComponentHealthTransactional,
  recordAppStackComponentWritableTransactional,
  removeAppStackDomainTransactional,
  repairOrphanedAppStackStatusesTransactional,
  resourceQuotas,
  setAppStackSecretTransactional,
  settleAppStackLinks,
  setAppStackVolumeStatusTransactional,
  sql,
  takeBackAppStacksOfPanelRestoreTransactional,
  touchAppStackComponentWritableObservedTransactional,
  transitionAppStackTransactional,
  updateAppStackDeploymentTransactional,
  updateAppTemplate,
  type AppStackRow,
  type AppStackWriteResult,
  type DatabaseClient,
  type EnqueueAppStackOperationInput,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "../src/index.js";

// The life of a stack after its create: enqueue per kind through the transition table, new revisions (components and
// volumes synced, quota charged by the delta), deployment settle, delete finalisation, boot repair and tenant reads.
const orgA = "org_sl_a";
const orgB = "org_sl_b";
const ALLOC: Record<string, string> = { [orgA]: "alloc_sl_a", [orgB]: "alloc_sl_b" };
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
const PARAMETERS = [
  { parameterKey: "title", value: "Hello" },
  { parameterKey: "port", value: 8080 },
];

interface PlanOptions {
  readonly components?: readonly string[];
  readonly volumes?: readonly string[];
  readonly ingress?: readonly { componentKey: string; port: number }[];
  /** Ports every component listens on. */
  readonly expose?: readonly number[];
  readonly templateVersionId?: string;
  readonly parameters?: NewAppStackRevision["parameters"];
}

function revisionFor(stack: Pick<AppStackRow, "id" | "organizationId" | "templateVersionId">, options: PlanOptions = {}): NewAppStackRevision {
  const componentKeys = options.components ?? ["web", "cache"];
  const volumeKeys = options.volumes ?? ["data"];
  const templateVersionId = options.templateVersionId ?? stack.templateVersionId;
  const revisionId = newAppEntityId("srev");
  const planHash = hex(`${revisionId}:${componentKeys.join(",")}`);
  return {
    revisionId,
    templateVersionId,
    plan: {
      schemaVersion: 1,
      stackId: stack.id,
      organizationId: stack.organizationId,
      hostAllocationId: ALLOC[stack.organizationId]!,
      templateVersionId,
      revisionId,
      planHash,
      components: componentKeys.map((key) => ({
        key,
        resources: { cpuMilli: 250, memoryBytes: "134217728" },
        ...(options.expose ? { expose: options.expose } : {}),
      })),
      volumes: volumeKeys.map((key) => ({ key })),
      ingress: options.ingress ?? [{ componentKey: componentKeys[0], port: 8080 }],
    },
    planHash,
    componentKeys,
    volumeKeys,
    cpuMilli: 250 * componentKeys.length,
    memoryBytes: 134217728 * componentKeys.length,
    parameters: options.parameters ?? PARAMETERS,
  };
}

describe("@hosting-panel/database — app stacks lifecycle", () => {
  let client: DatabaseClient;
  const db = (): HostingPanelDatabase => client.db;
  let counter = 0;
  let versionId = "";

  async function template(slug: string): Promise<{ templateId: string; versionId: string }> {
    const created = await createAppTemplate(db(), {
      slug,
      name: slug,
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: `source ${slug}`, specVersion: 1, compiledSchema: {}, specHash: hex(slug) },
    });
    await updateAppTemplate(db(), { templateId: created.template.id, enabled: true });
    return { templateId: created.template.id, versionId: created.version.id };
  }

  async function organization(id: string, quota = false) {
    await db().insert(organizations).values({ id, platformInstallationId: "pin_sl", name: id, slug: id.replace(/_/g, "-") });
    ALLOC[id] = `alloc_${id}`;
    await db().insert(hostAllocations).values({ id: ALLOC[id], hostId: "hst_sl", organizationId: id, status: "active" });
    if (quota) {
      await db().insert(resourceQuotas).values({
        id: `rq_${id}`,
        organizationId: id,
        hostAllocationId: ALLOC[id],
        maxSites: 10,
        maxServices: 8,
        maxCpuMilli: 4000,
        maxMemoryBytes: "4000000000",
        maxStorageBytes: "1000000000",
      });
    }
  }

  function create(org = orgA, options: PlanOptions & { draft?: boolean; name?: string } = {}): Promise<AppStackWriteResult> {
    counter += 1;
    const stackId = newAppEntityId("stk");
    const templateVersionId = options.templateVersionId ?? versionId;
    const common = {
      stackId,
      organizationId: org,
      hostAllocationId: ALLOC[org]!,
      templateVersionId,
      name: options.name ?? `Stack ${String(counter)}`,
      createdBy: null,
      idempotencyKey: `lc-create-${String(counter)}`,
      requestHash: hex(`create ${String(counter)}`),
    };
    return createAppStackTransactional(
      db(),
      options.draft
        ? { ...common, deploy: null, parameters: PARAMETERS, componentKeys: options.components ?? ["web", "cache"] }
        : { ...common, deploy: revisionFor({ id: stackId, organizationId: org, templateVersionId }, options) },
    );
  }

  /** Settles every operation of the stack and stores `status`, as a finished worker would. */
  async function ready(stackId: string, status: AppStackStatus = "running"): Promise<AppStackRow> {
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.resourceId, stackId));
    const [row] = await db().update(appStacks).set({ status }).where(eq(appStacks.id, stackId)).returning();
    return row!;
  }

  function enqueue(
    stack: AppStackRow,
    kind: AppStackOperationKind,
    over: Partial<EnqueueAppStackOperationInput> & { plan?: PlanOptions } = {},
  ): Promise<AppStackWriteResult> {
    counter += 1;
    const { plan, ...rest } = over;
    const needsRevision = kind === "stack.upgrade" || kind === "stack.rollback" || (kind === "stack.deploy" && stack.status === "draft");
    const revision = rest.revision !== undefined ? rest.revision : needsRevision ? revisionFor(stack, plan) : null;
    return enqueueAppStackOperationTransactional(db(), {
      organizationId: stack.organizationId,
      stackId: stack.id,
      kind,
      requestedByUserId: null,
      idempotencyKey: `lc-${String(counter)}`,
      requestHash: hex(`enqueue ${String(counter)}`),
      revision,
      destroyData: false,
      ...rest,
    });
  }

  const keysOf = async (stackId: string) => ({
    components: (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).map((c) => c.componentKey).sort(),
    volumes: (await db().select().from(appStackVolumes).where(eq(appStackVolumes.stackId, stackId))).map((v) => v.volumeKey).sort(),
    revisions: (await db().select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId))).length,
    deployments: (await db().select().from(appStackDeployments).where(eq(appStackDeployments.stackId, stackId))).length,
  });
  const quotaOf = async (id: string) => (await db().select().from(resourceQuotas).where(eq(resourceQuotas.id, id)))[0]!;
  const stackOf = async (id: string) => (await db().select().from(appStacks).where(eq(appStacks.id, id)))[0]!;
  const domain = (stack: AppStackRow, hostname: string, componentKey: string, internalPort: number) =>
    addAppStackDomainsTransactional(db(), {
      organizationId: stack.organizationId,
      stackId: stack.id,
      entries: [{ hostname, componentKey, internalPort }],
    });

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await db().insert(platformInstallations).values({ id: "pin_sl", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_sl",
      platformInstallationId: "pin_sl",
      name: "sl-host",
      hostname: "panel.sl.example",
      ipv4Address: "10.0.0.61",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    for (const org of [orgA, orgB]) {
      await db().insert(organizations).values({ id: org, platformInstallationId: "pin_sl", name: org, slug: org.replace(/_/g, "-") });
      await db().insert(hostAllocations).values({ id: ALLOC[org]!, hostId: "hst_sl", organizationId: org, status: "active" });
    }
    versionId = (await template("sl-alpha")).versionId;
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("enqueues every kind from every allowed status: target status, queued deployment, locked operation", async () => {
    for (const [kind, table] of Object.entries(APP_STACK_ENQUEUE_TRANSITIONS) as [AppStackOperationKind, Record<string, AppStackStatus>][]) {
      for (const [from, target] of Object.entries(table) as [AppStackStatus, AppStackStatus][]) {
        const created = await create(orgA, { draft: from === "draft" });
        const stack = from === "draft" ? created.stack : await ready(created.stack.id, from);
        // A recreation acts on what is applied, so an application with something applied is the one to try.
        if (kind === "stack.recreate_component") await db().update(appStacks).set({ appliedRevisionId: stack.desiredRevisionId }).where(eq(appStacks.id, stack.id));
        const result = await enqueue(stack, kind, kind === "stack.recreate_component" ? { componentKey: "web" } : {});
        expect([kind, from, result.stack.status]).toEqual([kind, from, target]);
        expect(result.idempotentReplay).toBe(false);
        expect(result.operation).toMatchObject({ kind, status: "queued", resourceId: stack.id, lockKey: `stack:${stack.id}` });
        expect(result.deployment).toMatchObject({ operationId: result.operation!.id, status: "queued", revisionId: result.stack.desiredRevisionId });
        const steps = await db().select().from(operationSteps).where(eq(operationSteps.operationId, result.operation!.id));
        expect(steps).toHaveLength(APP_STACK_STEPS_BY_KIND[kind].length);
      }
    }
  });

  it("a recreation names its component in the outbox payload and the revision that is applied, and changes no revision", async () => {
    const stack = await ready((await create()).stack.id);
    const upgraded = await enqueue(stack, "stack.upgrade", { plan: {} });
    // A version asked for but not applied: the recreation is on what runs, not on what is desired.
    const applied = (await keysOf(stack.id)).revisions;
    await ready(stack.id);
    const [first] = await db().select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stack.id)).orderBy(appStackRevisions.revisionNumber);
    await db().update(appStacks).set({ appliedRevisionId: first!.id }).where(eq(appStacks.id, stack.id));
    const result = await enqueue(await stackOf(stack.id), "stack.recreate_component", { componentKey: "cache" });
    expect(upgraded.stack.desiredRevisionId).not.toBe(first!.id);
    expect(result.deployment).toMatchObject({ revisionId: first!.id, replacedStatus: "running" });
    expect(result.stack).toMatchObject({ status: "updating", desiredRevisionId: upgraded.stack.desiredRevisionId });
    expect((await keysOf(stack.id)).revisions).toBe(applied);
    const [event] = await db().select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'operationId' = ${result.operation!.id}`);
    expect(event!.payload).toMatchObject({ stackId: stack.id, deploymentId: result.deployment!.id, revisionId: first!.id, componentKey: "cache" });
    // The other kinds carry no key.
    const other = await enqueue(await ready(stack.id), "stack.restart");
    const [otherEvent] = await db().select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'operationId' = ${other.operation!.id}`);
    expect(otherEvent!.payload).not.toHaveProperty("componentKey");
  });

  it("replays an enqueue by key and hash, and refuses the key with another request", async () => {
    const stack = await ready((await create()).stack.id);
    const input = { idempotencyKey: "lc-replay", requestHash: hex("replay") };
    const first = await enqueue(stack, "stack.restart", input);
    const again = await enqueue(stack, "stack.restart", input);
    expect(again).toMatchObject({ idempotentReplay: true, operation: { id: first.operation!.id }, deployment: { id: first.deployment!.id } });
    expect(again.revision?.id).toBe(first.revision!.id);
    expect((await keysOf(stack.id)).deployments).toBe(2);
    await expect(enqueue(stack, "stack.restart", { ...input, requestHash: hex("other") })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(enqueue(stack, "stack.stop", input)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("refuses a kind the current status does not allow, carrying the status, and writes nothing", async () => {
    const cases: [AppStackStatus, AppStackOperationKind][] = [
      ["running", "stack.start"],
      ["stopped", "stack.stop"],
      ["stopped", "stack.restart"],
      ["deleting", "stack.deploy"],
      ["delete_failed", "stack.upgrade"],
      ["draft", "stack.start"],
    ];
    for (const [status, kind] of cases) {
      const stack = await ready((await create()).stack.id, status);
      const err = await enqueue(stack, kind).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppStackRepositoryError);
      expect(err).toMatchObject({ code: "INVALID_TRANSITION", status });
      expect(await keysOf(stack.id)).toMatchObject({ revisions: 1, deployments: 1 });
      expect((await stackOf(stack.id)).status).toBe(status);
    }
  });

  it("attaches a web address to a draft, and the first deploy keeps it", async () => {
    const { stack } = await create(orgA, { draft: true });
    const [added] = await domain(stack, "draft.example", "web", 8080);
    expect(added).toMatchObject({ hostname: "draft.example", componentKey: "web", internalPort: 8080 });
    const deployed = await enqueue(stack, "stack.deploy");
    expect(deployed.stack).toMatchObject({ status: "queued", desiredRevisionId: deployed.revision!.id });
    expect(await keysOf(stack.id)).toEqual({ components: ["cache", "web"], volumes: ["data"], revisions: 1, deployments: 1 });
    const domains = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
    expect(domains.map((d) => [d.hostname, d.componentKey, d.internalPort])).toEqual([["draft.example", "web", 8080]]);
  });

  it("refuses to deploy a draft without a revision", async () => {
    const { stack } = await create(orgA, { draft: true });
    await expect(enqueue(stack, "stack.deploy", { revision: null })).rejects.toMatchObject({ code: "NO_REVISION" });
    expect((await stackOf(stack.id)).status).toBe("draft");
  });

  it("refuses while an operation holds the stack's lock, before any write", async () => {
    const { stack } = await create();
    await expect(enqueue(stack, "stack.stop")).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    const running = { ...stack, status: "running" as const };
    await db().update(appStacks).set({ status: "running" }).where(eq(appStacks.id, stack.id));
    await expect(enqueue(running, "stack.upgrade")).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    expect(await keysOf(stack.id)).toEqual({ components: ["cache", "web"], volumes: ["data"], revisions: 1, deployments: 1 });
  });

  it("upgrade and rollback: revision n+1, components synced, volumes kept, quota charged by the delta, parameters snapshotted", async () => {
    await organization("org_sl_quota", true);
    const t = await template("sl-upgrade");
    const created = await create("org_sl_quota", { templateVersionId: t.versionId, volumes: ["data", "logs"] });
    const firstRevision = created.revision!;
    let stack = await ready(created.stack.id);
    expect(await quotaOf("rq_org_sl_quota")).toMatchObject({ usedServices: 2, usedCpuMilli: 500 });

    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source v2", specVersion: 1, compiledSchema: {}, specHash: hex("v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const upgraded = await enqueue(stack, "stack.upgrade", {
      plan: {
        templateVersionId: v2.version.id,
        components: ["web", "worker", "queue"],
        volumes: ["data"],
        parameters: [{ parameterKey: "title", value: "Second" }],
      },
    });
    expect(upgraded.revision).toMatchObject({ revisionNumber: 2, templateVersionId: v2.version.id, parameters: [{ key: "title", value: "Second" }] });
    expect(upgraded.stack).toMatchObject({ status: "updating", templateVersionId: v2.version.id, desiredRevisionId: upgraded.revision!.id });
    expect(upgraded.deployment?.revisionId).toBe(upgraded.revision!.id);
    expect(await keysOf(stack.id)).toMatchObject({ components: ["queue", "web", "worker"], volumes: ["data", "logs"], revisions: 2 });
    expect(await quotaOf("rq_org_sl_quota")).toMatchObject({ usedServices: 3, usedCpuMilli: 750, usedMemoryBytes: String(3 * 134217728) });
    const stored = await db().select().from(appStackParameters).where(eq(appStackParameters.stackId, stack.id));
    expect(stored.map((p) => [p.parameterKey, p.publicValue])).toEqual([["title", "Second"]]);

    stack = await ready(stack.id);
    await expect(enqueue(stack, "stack.upgrade", { plan: { templateVersionId: t.versionId } })).rejects.toMatchObject({
      code: "TEMPLATE_UNPUBLISHED",
    });
    const rolledBack = await enqueue(stack, "stack.rollback", {
      plan: { templateVersionId: t.versionId, parameters: firstRevision.parameters.map((p) => ({ parameterKey: p.key, value: p.value })) },
    });
    expect(rolledBack.revision).toMatchObject({ revisionNumber: 3, templateVersionId: t.versionId, parameters: firstRevision.parameters });
    expect(rolledBack.stack.templateVersionId).toBe(t.versionId);
    expect(await keysOf(stack.id)).toMatchObject({ components: ["cache", "web"], volumes: ["data", "logs"], revisions: 3 });
    expect(await quotaOf("rq_org_sl_quota")).toMatchObject({ usedServices: 2, usedCpuMilli: 500 });
    expect((await listAppStackParameters(db(), { organizationId: "org_sl_quota", stackId: stack.id })).map((p) => p.publicValue)).toEqual([
      8080,
      "Hello",
    ]);
    const original = await getAppStackRevision(db(), { organizationId: "org_sl_quota", stackId: stack.id, revisionId: firstRevision.id });
    expect(original?.parameters).toEqual([
      { key: "port", value: 8080 },
      { key: "title", value: "Hello" },
    ]);
  });

  it("a deploy of a revision keeps the installed version of a template that is no longer published only when it says it changes private values alone (#299)", async () => {
    await organization("org_sl_keep");
    const t = await template("sl-keep");
    const created = await create("org_sl_keep", { templateVersionId: t.versionId });
    const stack = await ready(created.stack.id);
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source v2", specVersion: 1, compiledSchema: {}, specHash: hex("keep v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const before = await keysOf(stack.id);

    // The same refusal as before, for any deploy that does not say so, and for a plan of another version.
    await expect(enqueue(stack, "stack.deploy", { revision: revisionFor(stack) })).rejects.toMatchObject({ code: "TEMPLATE_UNPUBLISHED" });
    await expect(
      enqueue(stack, "stack.deploy", { revision: revisionFor(stack, { templateVersionId: v2.version.id }), privateValuesOnly: true }),
    ).rejects.toMatchObject({ code: "TEMPLATE_UNPUBLISHED" });
    // The flag is for a deploy: an upgrade to the version that is not published is refused as it was.
    await expect(enqueue(stack, "stack.upgrade", { revision: revisionFor(stack), privateValuesOnly: true })).rejects.toMatchObject({
      code: "TEMPLATE_UNPUBLISHED",
    });
    expect(await keysOf(stack.id)).toEqual(before);

    const kept = await enqueue(stack, "stack.deploy", { revision: revisionFor(stack), privateValuesOnly: true });
    expect(kept.revision).toMatchObject({ revisionNumber: 2, templateVersionId: t.versionId });
    expect(kept.stack).toMatchObject({ templateVersionId: t.versionId, desiredRevisionId: kept.revision!.id });
    expect(await keysOf(stack.id)).toMatchObject({ revisions: 2 });

    // A template that is archived keeps its installed versions deployable the same way.
    const again = await ready(stack.id);
    await archiveAppTemplate(db(), t.templateId);
    const archived = await enqueue(again, "stack.deploy", { revision: revisionFor(again), privateValuesOnly: true });
    expect(archived.revision).toMatchObject({ revisionNumber: 3, templateVersionId: t.versionId });
  });

  it("a settle that takes back an upgrade or a rollback leaves the rows its request wrote as they were before it, quota included", async () => {
    await organization("org_sl_restore", true);
    const t = await template("sl-restore");
    const created = await create("org_sl_restore", { templateVersionId: t.versionId, components: ["web", "cache"], volumes: ["data"] });
    const scope = { organizationId: "org_sl_restore", stackId: created.stack.id };
    const rev1 = created.revision!;
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: created.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: null,
      appliedRevisionId: rev1.id,
    });
    let stack = await ready(created.stack.id);
    await recordAppStackComponentHealthTransactional(db(), {
      ...scope,
      observedAt: new Date("2026-11-20T10:00:00Z"),
      components: [
        { componentKey: "web", health: "healthy" },
        { componentKey: "cache", health: "unhealthy" },
      ],
    });
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source restore v2", specVersion: 1, compiledSchema: {}, specHash: hex("restore v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const rows = async () => {
      const row = await stackOf(stack.id);
      return {
        stack: { desired: row.desiredRevisionId, applied: row.appliedRevisionId, version: row.templateVersionId, quota: row.resourceQuotaId },
        parameters: (await listAppStackParameters(db(), scope)).map((p) => [p.parameterKey, p.publicValue]),
        components: (await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.appliedRevisionId, c.health, c.healthObservedAt]),
        quota: await quotaOf("rq_org_sl_restore").then((q) => [q.usedServices, q.usedCpuMilli, q.usedMemoryBytes]),
      };
    };
    const takeBack = (write: AppStackWriteResult) =>
      updateAppStackDeploymentTransactional(db(), {
        ...scope,
        deploymentId: write.deployment!.id,
        deploymentStatus: "failed",
        problem: "STACK_IMAGE_PULL_FAILED",
        stackStatus: "running",
        restoreReplaced: true,
      });
    const before = await rows();
    expect(before.quota).toEqual([2, 500, String(2 * 134217728)]);

    // Upgrade: a smaller plan, other parameters, one component dropped and one added, a new volume.
    const upgrade = await enqueue(stack, "stack.upgrade", {
      plan: { templateVersionId: v2.version.id, components: ["web"], volumes: ["data", "logs"], parameters: [{ parameterKey: "title", value: "Second" }] },
    });
    expect(await rows()).not.toEqual(before);
    // The freed share is taken by someone else: the maximum is now what is used.
    await db().update(resourceQuotas).set({ maxServices: 1, maxCpuMilli: 250, maxMemoryBytes: "134217728" }).where(eq(resourceQuotas.id, "rq_org_sl_restore"));
    const settled = await takeBack(upgrade);
    expect(settled).toMatchObject({ status: "running", desiredRevisionId: rev1.id, templateVersionId: t.versionId });
    const after = await rows();
    // The dropped component comes back with the revision that runs; its health is the next observation's to write.
    expect(after).toEqual({
      ...before,
      components: before.components.map((c) => (c[0] === "cache" ? ["cache", rev1.id, "unknown", null] : c)),
    });
    // History stays: the failed deployment names the revision it tried, and that revision is kept. Volumes are never dropped.
    expect(await getAppStackDeployment(db(), { organizationId: scope.organizationId, deploymentId: upgrade.deployment!.id })).toMatchObject({
      status: "failed",
      revisionId: upgrade.revision!.id,
    });
    expect(await keysOf(stack.id)).toMatchObject({ components: ["cache", "web"], volumes: ["data", "logs"], revisions: 2 });

    // Rollback from an applied second revision: taken back to it.
    await db().update(resourceQuotas).set({ maxServices: 8, maxCpuMilli: 4000, maxMemoryBytes: "4000000000" }).where(eq(resourceQuotas.id, "rq_org_sl_restore"));
    stack = await ready(stack.id);
    const second = await enqueue(stack, "stack.upgrade", {
      plan: { templateVersionId: v2.version.id, components: ["web", "worker"], parameters: [{ parameterKey: "title", value: "Second" }] },
    });
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: second.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "running",
      appliedRevisionId: second.revision!.id,
    });
    stack = await ready(stack.id);
    const applied = await rows();
    const rollback = await enqueue(stack, "stack.rollback", { plan: { templateVersionId: t.versionId, components: ["web", "cache"] } });
    expect(await rows()).not.toEqual(applied);
    await takeBack(rollback);
    expect(await rows()).toEqual(applied);
    expect((await stackOf(stack.id)).desiredRevisionId).toBe(second.revision!.id);
  });

  it("a take-back goes back to the revision replaced even when none ran, and changes nothing when a web address now needs the target", async () => {
    const t = await template("sl-restore-none");
    const first = await create(orgA, { templateVersionId: t.versionId });
    const never = await ready(first.stack.id, "failed");
    const created = await create(orgA, { templateVersionId: t.versionId });
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source none v2", specVersion: 1, compiledSchema: {}, specHash: hex("none v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const settle =(stack: AppStackRow, write: AppStackWriteResult) =>
      updateAppStackDeploymentTransactional(db(), {
        organizationId: stack.organizationId,
        stackId: stack.id,
        deploymentId: write.deployment!.id,
        deploymentStatus: "failed",
        problem: "STACK_IMAGE_PULL_FAILED",
        stackStatus: "failed",
        restoreReplaced: true,
      });

    // Never applied: the target goes back to the revision asked for before, which never ran either.
    const upgrade = await enqueue(never, "stack.upgrade", { plan: { templateVersionId: v2.version.id, components: ["web"] } });
    expect(await settle(never, upgrade)).toMatchObject({ desiredRevisionId: first.revision!.id, appliedRevisionId: null, templateVersionId: t.versionId });
    expect((await listAppStackComponents(db(), { organizationId: orgA, stackId: never.id })).map((c) => [c.componentKey, c.appliedRevisionId])).toEqual([
      ["cache", null],
      ["web", null],
    ]);

    // A web address attached, while the upgrade ran, to a part only the new revision has: the target stays.
    const scope = { organizationId: orgA, stackId: created.stack.id };
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: created.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: null,
      appliedRevisionId: created.revision!.id,
    });
    const live = await ready(created.stack.id);
    const adding = await enqueue(live, "stack.upgrade", {
      plan: { templateVersionId: v2.version.id, components: ["web", "cache", "api"], ingress: [{ componentKey: "api", port: 9000 }] },
    });
    await domain(live, "api.restore.example", "api", 9000);
    expect(await settle(live, adding)).toMatchObject({ status: "failed", desiredRevisionId: adding.revision!.id, templateVersionId: v2.version.id });
    expect((await listAppStackComponents(db(), scope)).map((c) => c.componentKey)).toEqual(["api", "cache", "web"]);
  });

  it("a take-back counts the addresses being removed like live ones; one removed before the request never stops it (issue #112)", async () => {
    const t = await template("sl-restore-removing");
    const created = await create(orgA, { templateVersionId: t.versionId });
    const scope = { organizationId: orgA, stackId: created.stack.id };
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: created.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: null,
      appliedRevisionId: created.revision!.id,
      appliedRoutesHash: hex("routes removing"),
      appliedAddressesHash: hex("addresses removing"),
    });
    let stack = await ready(created.stack.id);
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source removing v2", specVersion: 1, compiledSchema: {}, specHash: hex("removing v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const withApi: PlanOptions = {
      templateVersionId: v2.version.id,
      components: ["web", "cache", "api"],
      ingress: [
        { componentKey: "web", port: 8080 },
        { componentKey: "api", port: 9000 },
      ],
    };
    const failed = (write: AppStackWriteResult) =>
      updateAppStackDeploymentTransactional(db(), {
        ...scope,
        deploymentId: write.deployment!.id,
        deploymentStatus: "failed",
        problem: "STACK_IMAGE_PULL_FAILED",
        stackStatus: "failed",
        restoreReplaced: true,
      });
    const removing = async () =>
      (await listAppStackDomains(db(), { ...scope, includeRemoving: true }))
        .filter((d) => d.removalRequestedAt !== null)
        .map((d) => d.hostname)
        .sort();

    // Marked while nothing ran, as the API allows it: its pair is one of the revision the request replaces.
    const [kept] = await domain(stack, "kept.takeback.example", "web", 8080);
    expect(await removeAppStackDomainTransactional(db(), { ...scope, domainId: kept!.id })).toBe(true);
    const first = await enqueue(stack, "stack.upgrade", { plan: withApi });
    expect(await failed(first)).toMatchObject({ desiredRevisionId: created.revision!.id, templateVersionId: t.versionId });
    expect((await listAppStackComponents(db(), scope)).map((c) => c.componentKey)).toEqual(["cache", "web"]);
    expect(await removing()).toEqual(["kept.takeback.example"]);

    // An address on a part only the new revision has, marked while the request ran (the API refuses that removal until
    // the request settles): it still references that part, so the target stays, as for a live one.
    stack = await ready(stack.id);
    const second = await enqueue(stack, "stack.upgrade", { plan: withApi });
    const [api] = await domain(stack, "api.takeback.example", "api", 9000);
    await db().update(appStackDomains).set({ removalRequestedAt: new Date() }).where(eq(appStackDomains.id, api!.id));
    expect(await failed(second)).toMatchObject({ desiredRevisionId: second.revision!.id, templateVersionId: v2.version.id });
    expect((await listAppStackComponents(db(), scope)).map((c) => c.componentKey)).toEqual(["api", "cache", "web"]);
    expect(await removing()).toEqual(["api.takeback.example", "kept.takeback.example"]);
  });

  it("a take-back puts back the target the request replaced, not the applied one, and gives back only what the request charged", async () => {
    await organization("org_sl_replaced", true);
    const t = await template("sl-replaced");
    const created = await create("org_sl_replaced", { templateVersionId: t.versionId, components: ["web", "cache"] });
    const scope = { organizationId: "org_sl_replaced", stackId: created.stack.id };
    const rev1 = created.revision!;
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: created.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: null,
      appliedRevisionId: rev1.id,
    });
    let stack = await ready(created.stack.id);
    const version = async (n: number) => {
      const added = await addAppTemplateVersion(db(), {
        templateId: t.templateId,
        createdBy: null,
        version: { source: `source replaced v${String(n)}`, specVersion: 1, compiledSchema: {}, specHash: hex(`replaced v${String(n)}`) },
      });
      await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: added.version.id });
      return added.version.id;
    };
    const rows = async () => {
      const row = await stackOf(stack.id);
      return {
        stack: { desired: row.desiredRevisionId, applied: row.appliedRevisionId, version: row.templateVersionId },
        parameters: (await listAppStackParameters(db(), scope)).map((p) => [p.parameterKey, p.publicValue]),
        components: (await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.appliedRevisionId, c.health]),
        quota: await quotaOf("rq_org_sl_replaced").then((q) => [q.usedServices, q.usedCpuMilli, q.usedMemoryBytes]),
      };
    };

    // Version 2 (one component) fails once create has started: it stays the target and holds one component's share.
    const v2 = await version(2);
    const second = await enqueue(stack, "stack.upgrade", {
      plan: { templateVersionId: v2, components: ["web"], parameters: [{ parameterKey: "title", value: "Second" }] },
    });
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: second.deployment!.id,
      deploymentStatus: "failed",
      problem: "STACK_HEALTH_TIMEOUT",
      stackStatus: "failed",
    });
    stack = await ready(stack.id, "failed");
    // Another application takes the freed share: what is used is now the maximum.
    const used = await quotaOf("rq_org_sl_replaced");
    await db()
      .update(resourceQuotas)
      .set({ maxServices: used.usedServices, maxCpuMilli: used.usedCpuMilli, maxMemoryBytes: used.usedMemoryBytes })
      .where(eq(resourceQuotas.id, "rq_org_sl_replaced"));
    const before = await rows();
    expect(before).toMatchObject({ stack: { desired: second.revision!.id, applied: rev1.id, version: v2 }, quota: [1, 250, "134217728"] });

    // Version 3 swaps the component and fails at the download: back to version 2, the target it replaced.
    const v3 = await version(3);
    const third = await enqueue(stack, "stack.upgrade", {
      plan: { templateVersionId: v3, components: ["api"], parameters: [{ parameterKey: "title", value: "Third" }] },
    });
    expect(await rows()).not.toEqual(before);
    const settled = await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: third.deployment!.id,
      deploymentStatus: "failed",
      problem: "STACK_IMAGE_PULL_FAILED",
      stackStatus: "failed",
      restoreReplaced: true,
    });
    expect(settled).toMatchObject({ desiredRevisionId: second.revision!.id, templateVersionId: v2, appliedRevisionId: rev1.id });
    expect(await rows()).toEqual(before);
  });

  it("refuses a revision of another template's version", async () => {
    const other = await template("sl-other");
    const stack = await ready((await create()).stack.id);
    for (const kind of ["stack.upgrade", "stack.rollback", "stack.deploy"] as const) {
      const revision = revisionFor(stack, { templateVersionId: other.versionId });
      await expect(enqueue(stack, kind, { revision })).rejects.toMatchObject({ code: "TEMPLATE_MISMATCH" });
    }
    expect(await keysOf(stack.id)).toMatchObject({ revisions: 1, deployments: 1 });
  });

  it("refuses COMPONENT_IN_USE when a new plan drops a domain's component or its ingress pair", async () => {
    const ingress = [
      { componentKey: "web", port: 8080 },
      { componentKey: "cache", port: 6379 },
    ];
    const stack = await ready((await create(orgA, { ingress })).stack.id);
    await domain(stack, "web.inuse.example", "web", 8080);
    await domain(stack, "cache.inuse.example", "cache", 6379);
    const plans: PlanOptions[] = [
      { components: ["web"], ingress: [{ componentKey: "web", port: 8080 }] },
      { components: ["web", "cache"], ingress: [{ componentKey: "web", port: 9090 }, { componentKey: "cache", port: 6379 }] },
      // The ingress pair survives but the component goes: the domain FK is the backstop.
      { components: ["web"], ingress },
    ];
    for (const plan of plans) {
      const err = await enqueue(stack, "stack.upgrade", { plan }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppStackRepositoryError);
      expect(err).toMatchObject({ code: "COMPONENT_IN_USE" });
      expect(await keysOf(stack.id)).toEqual({ components: ["cache", "web"], volumes: ["data"], revisions: 1, deployments: 1 });
    }
    expect((await enqueue(stack, "stack.upgrade", { plan: { ingress } })).revision?.revisionNumber).toBe(2);
  });

  it("refuses PATH_IN_USE when a new plan drops the target of a path rule (ADR-0037), whatever the API checked before", async () => {
    const ingress = [
      { componentKey: "web", port: 8080 },
      { componentKey: "cache", port: 6379 },
    ];
    const stack = await ready((await create(orgA, { ingress })).stack.id);
    const [row] = await domain(stack, "path.inuse.example", "web", 8080);
    // The path commits between the API's own check of the new plan and this transaction.
    await db()
      .update(appStackDomains)
      .set({ pathRoutes: [{ pathPrefix: "/cache", componentKey: "cache", port: 6379, stripPrefix: false }] })
      .where(eq(appStackDomains.id, row!.id));
    const plans: PlanOptions[] = [
      { ingress: [{ componentKey: "web", port: 8080 }] },
      { ingress: [{ componentKey: "web", port: 8080 }, { componentKey: "cache", port: 7000 }] },
    ];
    for (const kind of ["stack.upgrade", "stack.rollback"] as const) {
      for (const plan of plans) {
        const err = await enqueue(stack, kind, { plan }).catch((e: unknown) => e);
        expect(err, kind).toBeInstanceOf(AppStackRepositoryError);
        expect(err, kind).toMatchObject({ code: "PATH_IN_USE" });
        expect(await keysOf(stack.id)).toEqual({ components: ["cache", "web"], volumes: ["data"], revisions: 1, deployments: 1 });
      }
    }
    expect((await enqueue(stack, "stack.upgrade", { plan: { ingress } })).revision?.revisionNumber).toBe(2);
  });

  it("an address being removed in the way refuses ADDRESS_REMOVING; a live one in the way keeps its own refusal (issue #112)", async () => {
    const ingress = [
      { componentKey: "web", port: 8080 },
      { componentKey: "cache", port: 6379 },
    ];
    const stack = await ready((await create(orgA, { ingress })).stack.id);
    const mark = (id: string) => db().update(appStackDomains).set({ removalRequestedAt: new Date() }).where(eq(appStackDomains.id, id));
    const [cache] = await domain(stack, "cache.removing.example", "cache", 6379);
    const [pathed] = await domain(stack, "path.removing.example", "web", 8080);
    await db()
      .update(appStackDomains)
      .set({ pathRoutes: [{ pathPrefix: "/cache", componentKey: "cache", port: 6379, stripPrefix: false }] })
      .where(eq(appStackDomains.id, pathed!.id));
    await mark(cache!.id);
    await mark(pathed!.id);
    const dropsCache: PlanOptions = { components: ["web"], ingress: [{ componentKey: "web", port: 8080 }] };
    const refusal = async (kind: "stack.upgrade" | "stack.rollback") => enqueue(stack, kind, { plan: dropsCache }).catch((e: unknown) => e);
    const unchanged = { components: ["cache", "web"], volumes: ["data"], revisions: 1, deployments: 1 };
    for (const kind of ["stack.upgrade", "stack.rollback"] as const) {
      expect(await refusal(kind), kind).toMatchObject({ name: "AppStackRepositoryError", code: "ADDRESS_REMOVING" });
      expect(await keysOf(stack.id)).toEqual(unchanged);
    }
    // A live address on the same component: the customer has something to remove.
    const [live] = await domain(stack, "live.removing.example", "cache", 6379);
    expect(await refusal("stack.upgrade")).toMatchObject({ code: "COMPONENT_IN_USE" });
    await db().delete(appStackDomains).where(eq(appStackDomains.id, live!.id));
    const [livePath] = await domain(stack, "livepath.removing.example", "web", 8080);
    await db()
      .update(appStackDomains)
      .set({ pathRoutes: [{ pathPrefix: "/cache", componentKey: "cache", port: 6379, stripPrefix: false }] })
      .where(eq(appStackDomains.id, livePath!.id));
    expect(await refusal("stack.upgrade")).toMatchObject({ code: "PATH_IN_USE" });
    expect(await keysOf(stack.id)).toEqual(unchanged);
  });

  // Issue #366: an address given to an application never installed queues nothing and holds nothing, so the install that was
  // compiled a moment before meets it only at the lock of the stack row, where the primary address is read again.
  it("a plan compiled with another primary address than the application has now is refused PLAN_CHANGED and queues nothing (issue #366)", async () => {
    const draft = (await create(orgA, { draft: true })).stack;
    const state = async (stackId: string) => ({
      ...(await keysOf(stackId)),
      operations: (await db().select().from(operations).where(eq(operations.resourceId, stackId))).length,
      stack: (({ status, desiredRevisionId }) => ({ status, desiredRevisionId }))(await stackOf(stackId)),
    });
    const untouched = await state(draft.id);
    await domain(draft, "late.install.example", "web", 8080);

    // Compiled before the address existed, or with an address that is not the primary one: nothing is queued.
    for (const host of [null, "other.install.example"]) {
      const stale = await enqueue(draft, "stack.deploy", { applicationHost: host }).catch((e: unknown) => e);
      expect(stale, String(host)).toBeInstanceOf(AppStackRepositoryError);
      expect(stale, String(host)).toMatchObject({ code: "PLAN_CHANGED" });
      expect(await state(draft.id), String(host)).toEqual(untouched);
    }
    // The address the plan was compiled with is the primary one: queued as it always was.
    const queued = await enqueue(draft, "stack.deploy", { applicationHost: "late.install.example" });
    expect(queued.revision?.revisionNumber).toBe(1);
    expect(queued.stack.desiredRevisionId).toBe(queued.revision?.id);

    // An upgrade and a way back are installs of a plan too, compiled with the address of their own time.
    const running = await ready(draft.id);
    for (const kind of ["stack.upgrade", "stack.rollback"] as const) {
      const before = await state(running.id);
      const stale = await enqueue(running, kind, { applicationHost: null }).catch((e: unknown) => e);
      expect(stale, kind).toMatchObject({ name: "AppStackRepositoryError", code: "PLAN_CHANGED" });
      expect(await state(running.id), kind).toEqual(before);
      expect((await enqueue(running, kind, { applicationHost: "late.install.example" })).revision?.revisionNumber, kind).toBeGreaterThan(1);
      await ready(running.id);
    }

    // The primary address that went away is a change too: an application left with none refuses a plan compiled with one.
    await db().delete(appStackDomains).where(eq(appStackDomains.stackId, draft.id));
    const gone = await enqueue(await stackOf(draft.id), "stack.upgrade", { applicationHost: "late.install.example" }).catch((e: unknown) => e);
    expect(gone).toMatchObject({ code: "PLAN_CHANGED" });

    // A request that names no address compares nothing: the plan does not read one.
    expect((await enqueue(await ready(draft.id), "stack.upgrade", {})).revision).not.toBeNull();
  });

  it("delete with destroyData marks every volume for destruction", async () => {
    const stack = await ready((await create(orgA, { volumes: ["data", "logs"] })).stack.id);
    const result = await enqueue(stack, "stack.delete", { destroyData: true });
    expect(result.stack.status).toBe("deleting");
    const volumes = await listAppStackVolumes(db(), { organizationId: orgA, stackId: stack.id });
    expect(volumes.map((v) => [v.volumeKey, v.retentionPolicy])).toEqual([
      ["data", "destroy"],
      ["logs", "destroy"],
    ]);
  });

  it("a database that applications still use is not deleted, whatever the state of the link (ADR-0039)", async () => {
    const database = await ready((await create()).stack.id);
    const app = await ready((await create()).stack.id);
    const link = await createAppStackLinkTransactional(db(), {
      organizationId: orgA,
      consumerStackId: app.id,
      providerStackId: database.id,
      createdBy: null,
    });
    const operationsBefore = (await db().select().from(operations).where(eq(operations.resourceId, database.id))).length;
    for (const prepare of [
      async () => undefined,
      async () => void (await db().execute(`update app_stack_links set state = 'active' where id = '${link.id}'`)),
      async () => void (await markAppStackLinkRemoving(db(), { organizationId: orgA, stackId: app.id, linkId: link.id })),
    ]) {
      await prepare();
      const err = await enqueue(database, "stack.delete").then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AppStackRepositoryError);
      expect((err as AppStackRepositoryError).code).toBe("DATABASE_IN_USE");
    }
    expect((await stackOf(database.id)).status).toBe("running");
    expect((await db().select().from(operations).where(eq(operations.resourceId, database.id))).length).toBe(operationsBefore);
    // Every other change of the database is still taken.
    expect((await enqueue(database, "stack.restart")).stack.status).not.toBe("running");
  });

  it("a database that applications use takes only a version with one part on one port (ADR-0039)", async () => {
    const one = { components: ["db"], ingress: [] };
    const database = await ready((await create(orgA, { ...one, expose: [3306] })).stack.id);
    const app = await ready((await create()).stack.id);
    const refused = async (plan: PlanOptions) => {
      const err = await enqueue(await ready(database.id), "stack.upgrade", { plan }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AppStackRepositoryError);
      expect((err as AppStackRepositoryError).code).toBe("DATABASE_IN_USE");
    };
    // With no application linked, any version is taken.
    expect((await enqueue(database, "stack.upgrade", { plan: { ...one, expose: [3306, 33060] } })).revision?.revisionNumber).toBe(2);
    await ready(database.id);
    const link = await createAppStackLinkTransactional(db(), {
      organizationId: orgA,
      consumerStackId: app.id,
      providerStackId: database.id,
      createdBy: null,
    });
    await refused({ components: ["db", "admin"], ingress: [], expose: [3306] });
    await refused({ ...one, expose: [3306, 33060] });
    await refused({ ...one, expose: [] });
    await refused(one);
    expect((await stackOf(database.id)).status).toBe("running");
    expect((await enqueue(await ready(database.id), "stack.upgrade", { plan: { ...one, expose: [5432] } })).revision?.revisionNumber).toBe(3);
    // Once the application is gone from the link, the database is free again.
    await db().delete(appStackLinks).where(eq(appStackLinks.id, link.id));
    expect((await enqueue(await ready(database.id), "stack.upgrade", { plan: { components: ["db", "admin"], ingress: [] } })).revision?.revisionNumber).toBe(4);
  });

  it("a database whose application is being deleted keeps its one part on one port until the server has detached it (ADR-0039)", async () => {
    const one = { components: ["db"], ingress: [] };
    const database = await ready((await create(orgA, { ...one, expose: [3306] })).stack.id);
    const app = await ready((await create()).stack.id);
    await createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: app.id, providerStackId: database.id, createdBy: null });
    await enqueue(app, "stack.delete");
    const rows = async () => (await listAppStackLinksOfProvider(db(), database.id)).map((row) => row.state);
    expect(await rows()).toEqual(["removing"]);
    // The row waits for the links pass: a version the executor cannot detach from would leave it `removing` for good.
    for (const plan of [{ components: ["db", "admin"], ingress: [] }, { ...one, expose: [3306, 33060] }, { ...one, expose: [] }]) {
      await expect(enqueue(await ready(database.id), "stack.upgrade", { plan })).rejects.toMatchObject({ code: "DATABASE_IN_USE" });
    }
    expect((await stackOf(database.id)).status).toBe("running");
    // A version that keeps the one part on one port is still taken.
    expect((await enqueue(await ready(database.id), "stack.upgrade", { plan: { ...one, expose: [5432] } })).revision?.revisionNumber).toBe(2);
    // The links pass has confirmed the detach: the row is gone and any version is taken.
    const [removing] = await listAppStackLinksOfProvider(db(), database.id);
    await settleAppStackLinks(db(), { providerStackId: database.id, active: [], pending: [], removed: [removing!.id] });
    expect(await rows()).toEqual([]);
    expect((await enqueue(await ready(database.id), "stack.upgrade", { plan: { components: ["db", "admin"], ingress: [] } })).revision?.revisionNumber).toBe(3);
  });

  it("the removing link of an application whose delete has settled still counts for a version with several parts (ADR-0039)", async () => {
    const one = { components: ["db"], ingress: [] };
    const database = await ready((await create(orgA, { ...one, expose: [3306] })).stack.id);
    const app = await ready((await create()).stack.id);
    await createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: app.id, providerStackId: database.id, createdBy: null });
    await enqueue(app, "stack.delete");
    // The delete settles before the links pass has detached the database: the row is `removing` and its application is gone.
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, app.id));
    const [removing] = await listAppStackLinksOfProvider(db(), database.id);
    expect(removing?.state).toBe("removing");
    await expect(enqueue(await ready(database.id), "stack.upgrade", { plan: { components: ["db", "admin"], ingress: [] } })).rejects.toMatchObject({
      code: "DATABASE_IN_USE",
    });
    // The links pass is the only thing that deletes the row, and with several parts it could not.
    await settleAppStackLinks(db(), { providerStackId: database.id, active: [], pending: [], removed: [removing!.id] });
    expect(await listAppStackLinksOfProvider(db(), database.id)).toEqual([]);
    expect((await enqueue(await ready(database.id), "stack.upgrade", { plan: { components: ["db", "admin"], ingress: [] } })).revision?.revisionNumber).toBe(2);
  });

  it("deleting an application marks its own links removing and leaves the links of the others (ADR-0039)", async () => {
    const database = await ready((await create()).stack.id);
    const [leaving, staying] = [await ready((await create()).stack.id), await ready((await create()).stack.id)];
    for (const app of [leaving, staying]) {
      await createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: app.id, providerStackId: database.id, createdBy: null });
    }
    const states = async () => (await listAppStackLinksOfProvider(db(), database.id)).map((row) => [row.consumerStackId, row.state]).sort();
    // A change that is not a delete touches no link.
    await enqueue(leaving, "stack.stop");
    expect(await states()).toEqual([[leaving.id, "pending"], [staying.id, "pending"]].sort());
    const result = await enqueue(await ready(leaving.id, "stopped"), "stack.delete");
    expect(result.stack.status).toBe("deleting");
    // The row stays until the server confirms the database is detached (the next links pass settles it).
    expect(await states()).toEqual([[leaving.id, "removing"], [staying.id, "pending"]].sort());
    // The database can go once the last application's delete is queued: its row no longer holds the database back.
    await enqueue(await ready(staying.id), "stack.delete");
    expect((await enqueue(database, "stack.delete")).stack.status).toBe("deleting");
    expect(await listAppStackLinksOfProvider(db(), database.id)).toEqual([]);
  });

  it("a link of an application being deleted counts towards the limit of its database until the server has detached it (ADR-0039)", async () => {
    const database = await ready((await create()).stack.id);
    const apps: AppStackRow[] = [];
    for (let i = 0; i < 8; i += 1) {
      const app = await ready((await create()).stack.id);
      apps.push(app);
      await createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: app.id, providerStackId: database.id, createdBy: null });
    }
    await enqueue(apps[0]!, "stack.delete");
    const ninth = await ready((await create()).stack.id);
    const link = () =>
      createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: ninth.id, providerStackId: database.id, createdBy: null });
    await expect(link()).rejects.toMatchObject({ code: "LINK_LIMIT_DATABASE" });
    // The delete fails half way: the retry marks the same row again and nothing is lost.
    await enqueue(await ready(apps[0]!.id, "delete_failed"), "stack.delete");
    expect((await listAppStackLinksOfProvider(db(), database.id)).filter((row) => row.state === "removing")).toHaveLength(1);
    await expect(link()).rejects.toMatchObject({ code: "LINK_LIMIT_DATABASE" });
    // The server confirmed the detach: the row goes and the place is free.
    const [removing] = (await listAppStackLinksOfProvider(db(), database.id)).filter((row) => row.state === "removing");
    await settleAppStackLinks(db(), { providerStackId: database.id, active: [], pending: [], removed: [removing!.id] });
    expect((await link()).consumerStackId).toBe(ninth.id);
  });

  it("a database can be deleted while the delete of its only application is queued or failed, but not while a customer is disconnecting a live one (ADR-0039)", async () => {
    const database = await ready((await create()).stack.id);
    const [deleting, failed, live] = [await ready((await create()).stack.id), await ready((await create()).stack.id), await ready((await create()).stack.id)];
    for (const app of [deleting, failed, live]) {
      await createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: app.id, providerStackId: database.id, createdBy: null });
    }
    await enqueue(deleting, "stack.delete");
    await enqueue(failed, "stack.delete");
    await db().update(appStacks).set({ status: "delete_failed" }).where(eq(appStacks.id, failed.id));
    // The live application still counts, in the state it is in, `removing` included.
    for (const state of ["pending", "active", "removing"] as const) {
      await db().update(appStackLinks).set({ state }).where(eq(appStackLinks.consumerStackId, live.id));
      await expect(enqueue(database, "stack.delete"), state).rejects.toMatchObject({ code: "DATABASE_IN_USE" });
    }
    await db().delete(appStackLinks).where(eq(appStackLinks.consumerStackId, live.id));
    expect((await listAppStackLinksOfProvider(db(), database.id)).map((row) => row.state)).toEqual(["removing", "removing"]);
    expect((await enqueue(database, "stack.delete")).stack.status).toBe("deleting");
    // The rows of the database go with it, as before.
    expect(await listAppStackLinksOfProvider(db(), database.id)).toEqual([]);
  });

  it("a link of an application that is already deleted does not hold its database back, and goes with it (ADR-0039)", async () => {
    const database = await ready((await create()).stack.id);
    const app = await ready((await create()).stack.id);
    await createAppStackLinkTransactional(db(), { organizationId: orgA, consumerStackId: app.id, providerStackId: database.id, createdBy: null });
    // What a previous release does when it deletes the application: the row is marked, the link is left.
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, app.id));
    expect(await listAppStackLinksOfProvider(db(), database.id)).toHaveLength(1);
    expect((await enqueue(database, "stack.delete")).stack.status).toBe("deleting");
    expect(await listAppStackLinksOfProvider(db(), database.id)).toEqual([]);
  });

  it("writes the retention policy from destroyData on every delete, and ignores it for every other kind", async () => {
    const created = await create(orgA, { volumes: ["data", "logs"] });
    let stack = await ready(created.stack.id);
    const policies = async () => (await listAppStackVolumes(db(), { organizationId: orgA, stackId: stack.id })).map((v) => v.retentionPolicy);
    await enqueue(stack, "stack.restart", { destroyData: true });
    expect(await policies()).toEqual(["retain", "retain"]);
    stack = await ready(stack.id);
    await setAppStackVolumeStatusTransactional(db(), { organizationId: orgA, stackId: stack.id, volumeKeys: ["data", "logs"], status: "present" });

    const destroying = await enqueue(stack, "stack.delete", { destroyData: true });
    expect(await policies()).toEqual(["destroy", "destroy"]);
    const scope = { organizationId: orgA, stackId: stack.id };
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: destroying.deployment!.id,
      deploymentStatus: "failed",
      problem: "STACK_VOLUME_IN_USE",
      stackStatus: "delete_failed",
    });
    stack = await ready(stack.id, "delete_failed");
    const retry = await enqueue(stack, "stack.delete");
    expect(await policies()).toEqual(["retain", "retain"]);
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: retry.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "deleted",
    });
    expect((await listAppStackVolumes(db(), { ...scope, includeDeleted: true })).map((v) => v.status)).toEqual(["retained", "retained"]);
  });

  it("moves the stack status only through allowed transitions", async () => {
    const { stack } = await create();
    expect((await transitionAppStackTransactional(db(), { organizationId: orgA, stackId: stack.id, to: "deploying" })).status).toBe("deploying");
    expect((await transitionAppStackTransactional(db(), { organizationId: orgA, stackId: stack.id, to: "deploying" })).status).toBe("deploying");
    await expect(transitionAppStackTransactional(db(), { organizationId: orgA, stackId: stack.id, to: "stopped" })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      status: "deploying",
    });
    await expect(transitionAppStackTransactional(db(), { organizationId: orgB, stackId: stack.id, to: "failed" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("settles a deployment: ended_at on terminal statuses, applied revision on stack and components, problem kept on success", async () => {
    const { stack, deployment, revision } = await create();
    const scope = { organizationId: orgA, stackId: stack.id, deploymentId: deployment!.id };
    await transitionAppStackTransactional(db(), { organizationId: orgA, stackId: stack.id, to: "deploying" });
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "running", problem: null, stackStatus: null });
    expect((await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: deployment!.id }))?.endedAt).toBeNull();

    await expect(
      updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "succeeded", problem: null, stackStatus: "stopped" }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION", status: "deploying" });
    expect((await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: deployment!.id }))?.status).toBe("running");

    const settled = await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentStatus: "succeeded",
      problem: "STACK_ROUTES_PENDING",
      stackStatus: "degraded",
      appliedRevisionId: revision!.id,
      appliedRoutesHash: hex("routes"),
    });
    expect(settled).toMatchObject({ status: "degraded", appliedRevisionId: revision!.id, appliedRoutesHash: hex("routes") });
    const row = await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: deployment!.id });
    expect(row).toMatchObject({ status: "succeeded", problem: "STACK_ROUTES_PENDING" });
    expect(row?.endedAt).toBeInstanceOf(Date);
    const components = await listAppStackComponents(db(), { organizationId: orgA, stackId: stack.id });
    expect(components.map((c) => c.appliedRevisionId)).toEqual([revision!.id, revision!.id]);
  });

  it("writes the fingerprint of the published addresses with the routes hash only; a routes hash written alone clears it (ADR-0037)", async () => {
    const { stack, deployment } = await create();
    const scope = { organizationId: orgA, stackId: stack.id, deploymentId: deployment!.id, problem: null, stackStatus: null };
    const stored = async () => (await getAppStack(db(), { organizationId: orgA, stackId: stack.id }))!;
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "running", appliedRoutesHash: hex("routes"), appliedAddressesHash: hex("addresses") });
    expect(await stored()).toMatchObject({ appliedRoutesHash: hex("routes"), appliedAddressesHash: hex("addresses") });
    // A write that names neither leaves both.
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "running" });
    expect(await stored()).toMatchObject({ appliedRoutesHash: hex("routes"), appliedAddressesHash: hex("addresses") });
    // A stop or a recovery writes the routes hash alone: what the addresses were is not known any more.
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "succeeded", appliedRoutesHash: null });
    expect(await stored()).toMatchObject({ appliedRoutesHash: null, appliedAddressesHash: null });
  });

  it("a settle that records routes published with their fingerprint, or no route file, deletes the addresses being removed (issue #112)", async () => {
    const { stack, deployment } = await create();
    const scope = { organizationId: orgA, stackId: stack.id, deploymentId: deployment!.id, problem: null, stackStatus: null };
    const ref = { organizationId: orgA, stackId: stack.id };
    await db().update(appStacks).set({ appliedRoutesHash: hex("routes") }).where(eq(appStacks.id, stack.id));
    const [kept] = await domain(stack, "kept.settle.example", "web", 8080);
    const [gone] = await domain(stack, "gone.settle.example", "web", 8080);
    await removeAppStackDomainTransactional(db(), { ...ref, domainId: gone!.id });
    const names = async () => (await listAppStackDomains(db(), { ...ref, includeRemoving: true })).map((r) => r.hostname);
    // Neither a write without routes nor routes whose addresses are not known (a recovery) says what the file holds.
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "running" });
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "running", appliedRoutesHash: hex("unconfirmed") });
    expect(await names()).toEqual(["gone.settle.example", "kept.settle.example"]);
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "running", appliedRoutesHash: hex("routes 2"), appliedAddressesHash: hex("addresses") });
    expect(await names()).toEqual(["kept.settle.example"]);
    await domain(await create(orgB).then((c) => c.stack), "gone.settle.example", "web", 8080);

    await removeAppStackDomainTransactional(db(), { ...ref, domainId: kept!.id });
    expect(await names()).toEqual(["kept.settle.example"]);
    await updateAppStackDeploymentTransactional(db(), { ...scope, deploymentStatus: "succeeded", appliedRoutesHash: null });
    expect(await names()).toEqual([]);
  });

  it("finalises a delete: quota released, domains and components gone, volumes retained, secrets kept, name reusable", async () => {
    await organization("org_sl_final", true);
    const created = await create("org_sl_final", { name: "Final" });
    let stack = await ready(created.stack.id);
    await setAppStackVolumeStatusTransactional(db(), { organizationId: "org_sl_final", stackId: stack.id, volumeKeys: ["data"], status: "present" });
    await domain(stack, "final.example", "web", 8080);
    await setAppStackSecretTransactional(db(), {
      organizationId: "org_sl_final",
      stackId: stack.id,
      parameterKey: "app_secret",
      value: "s3cr3t-value",
      masterKey: "e".repeat(64),
    });
    const deletion = await enqueue(stack, "stack.delete");
    stack = deletion.stack;
    const deleted = await updateAppStackDeploymentTransactional(db(), {
      organizationId: "org_sl_final",
      stackId: stack.id,
      deploymentId: deletion.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "deleted",
    });
    expect(deleted).toMatchObject({ status: "deleted", resourceQuotaId: null });
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    expect(await quotaOf("rq_org_sl_final")).toMatchObject({ usedServices: 0, usedCpuMilli: 0, usedMemoryBytes: "0" });
    expect(await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id))).toEqual([]);
    expect((await keysOf(stack.id)).components).toEqual([]);
    const scope = { organizationId: "org_sl_final", stackId: stack.id };
    expect((await listAppStackVolumes(db(), { ...scope, includeDeleted: true })).map((v) => v.status)).toEqual(["retained"]);
    expect(await listAppStackVolumes(db(), scope)).toEqual([]);
    expect(await db().select().from(appStackSecrets).where(eq(appStackSecrets.stackId, stack.id))).toHaveLength(1);
    expect(await getAppStack(db(), scope)).toBeNull();
    expect(await getAppStackRevision(db(), { ...scope, revisionId: created.revision!.id })).not.toBeNull();
    expect(await getAppStackDeployment(db(), { organizationId: "org_sl_final", deploymentId: deletion.deployment!.id })).not.toBeNull();
    expect((await create("org_sl_final", { name: "final" })).stack.name).toBe("final");

    const destroyed = await ready((await create("org_sl_final", { name: "Destroyed" })).stack.id);
    await setAppStackSecretTransactional(db(), {
      organizationId: "org_sl_final",
      stackId: destroyed.id,
      parameterKey: "app_secret",
      value: "s3cr3t-value",
      masterKey: "e".repeat(64),
    });
    const destroying = await enqueue(destroyed, "stack.delete", { destroyData: true });
    await updateAppStackDeploymentTransactional(db(), {
      organizationId: "org_sl_final",
      stackId: destroyed.id,
      deploymentId: destroying.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "deleted",
    });
    const volumes = await listAppStackVolumes(db(), { organizationId: "org_sl_final", stackId: destroyed.id, includeDeleted: true });
    expect(volumes.map((v) => v.status)).toEqual(["removed"]);
    expect(await db().select().from(appStackSecrets).where(eq(appStackSecrets.stackId, destroyed.id))).toEqual([]);
  });

  it("finalises a delete of volumes never created as removed, so they keep no secret alive", async () => {
    const created = await create(orgA, { volumes: ["data", "logs"] });
    const stack = await ready(created.stack.id);
    await setAppStackVolumeStatusTransactional(db(), { organizationId: orgA, stackId: stack.id, volumeKeys: ["logs"], status: "present" });
    await setAppStackSecretTransactional(db(), {
      organizationId: orgA,
      stackId: stack.id,
      parameterKey: "app_secret",
      value: "s3cr3t-value",
      masterKey: "e".repeat(64),
    });
    const deletion = await enqueue(stack, "stack.delete");
    const scope = { organizationId: orgA, stackId: stack.id };
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: deletion.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "deleted",
    });
    const volumes = await listAppStackVolumes(db(), { ...scope, includeDeleted: true });
    expect(volumes.map((v) => [v.volumeKey, v.status])).toEqual([
      ["data", "removed"],
      ["logs", "retained"],
    ]);
    expect(await db().select().from(appStackSecrets).where(eq(appStackSecrets.stackId, stack.id))).toHaveLength(1);

    const pendingOnly = await ready((await create()).stack.id);
    await setAppStackSecretTransactional(db(), {
      organizationId: orgA,
      stackId: pendingOnly.id,
      parameterKey: "app_secret",
      value: "s3cr3t-value",
      masterKey: "e".repeat(64),
    });
    const gone = await enqueue(pendingOnly, "stack.delete");
    await updateAppStackDeploymentTransactional(db(), {
      organizationId: orgA,
      stackId: pendingOnly.id,
      deploymentId: gone.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "deleted",
    });
    expect((await listAppStackVolumes(db(), { organizationId: orgA, stackId: pendingOnly.id, includeDeleted: true })).map((v) => v.status)).toEqual([
      "removed",
    ]);
    expect(await db().select().from(appStackSecrets).where(eq(appStackSecrets.stackId, pendingOnly.id))).toEqual([]);
  });

  it("finalises a delete of volumes missing after a restore as removed, so they keep no secret alive", async () => {
    const deleteWith = async (statuses: Record<string, "missing" | "present">) => {
      const stack = await ready((await create(orgA, { volumes: Object.keys(statuses) })).stack.id);
      const scope = { organizationId: orgA, stackId: stack.id };
      for (const [volumeKey, status] of Object.entries(statuses)) {
        await setAppStackVolumeStatusTransactional(db(), { ...scope, volumeKeys: [volumeKey], status });
      }
      await setAppStackSecretTransactional(db(), { ...scope, parameterKey: "app_secret", value: "s3cr3t-value", masterKey: "e".repeat(64) });
      const deletion = await enqueue(stack, "stack.delete");
      await updateAppStackDeploymentTransactional(db(), {
        ...scope,
        deploymentId: deletion.deployment!.id,
        deploymentStatus: "succeeded",
        problem: null,
        stackStatus: "deleted",
      });
      return {
        volumes: (await listAppStackVolumes(db(), { ...scope, includeDeleted: true })).map((v) => [v.volumeKey, v.status]),
        secrets: await db().select().from(appStackSecrets).where(eq(appStackSecrets.stackId, stack.id)),
      };
    };

    const restored = await deleteWith({ data: "missing", logs: "missing" });
    expect(restored.volumes).toEqual([
      ["data", "removed"],
      ["logs", "removed"],
    ]);
    expect(restored.secrets).toEqual([]);

    const mixed = await deleteWith({ data: "missing", logs: "present" });
    expect(mixed.volumes).toEqual([
      ["data", "removed"],
      ["logs", "retained"],
    ]);
    expect(mixed.secrets).toHaveLength(1);
  });

  it("records component health and volume status, ignoring unknown keys", async () => {
    const { stack } = await create();
    const observedAt = new Date("2026-11-22T10:00:00.000Z");
    await recordAppStackComponentHealthTransactional(db(), {
      organizationId: orgA,
      stackId: stack.id,
      observedAt,
      components: [
        { componentKey: "web", health: "healthy" },
        { componentKey: "ghost", health: "unhealthy" },
      ],
    });
    const components = await listAppStackComponents(db(), { organizationId: orgA, stackId: stack.id });
    expect(components.map((c) => [c.componentKey, c.health, c.healthObservedAt?.toISOString() ?? null])).toEqual([
      ["cache", "unknown", null],
      ["web", "healthy", observedAt.toISOString()],
    ]);
    await setAppStackVolumeStatusTransactional(db(), { organizationId: orgA, stackId: stack.id, volumeKeys: ["data", "ghost"], status: "present" });
    expect((await listAppStackVolumes(db(), { organizationId: orgA, stackId: stack.id })).map((v) => v.status)).toEqual(["present"]);
  });

  it("the time of a component moves only when its health changes, so it says since when the component is as it is (#356)", async () => {
    const { stack } = await create();
    const scope = { organizationId: orgA, stackId: stack.id };
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 12, minutes));
    const changedAt = async () => new Map((await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.updatedAt.getTime()]));
    const read = (observedAt: Date, health: AppStackComponentHealth) =>
      recordAppStackComponentHealthTransactional(db(), { ...scope, observedAt, components: [{ componentKey: "web", health }] });

    await read(at(1), "unhealthy");
    const first = (await changedAt()).get("web")!;
    await new Promise((resolve) => setTimeout(resolve, 15));

    // The same health read again, even a minute later: the reading is newer, the component has not changed.
    await read(at(2), "unhealthy");
    expect((await changedAt()).get("web")).toBe(first);
    expect((await listAppStackComponents(db(), scope)).find((c) => c.componentKey === "web")!.healthObservedAt?.toISOString()).toBe(at(2).toISOString());

    // Another health, and then the same one back: each change moves it.
    await read(at(3), "healthy");
    const healed = (await changedAt()).get("web")!;
    expect(healed).toBeGreaterThan(first);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await read(at(4), "unhealthy");
    expect((await changedAt()).get("web")).toBeGreaterThan(healed);
  });

  it("the start of a component's trouble survives a flap and starts again after the quiet period (#361)", async () => {
    const { stack } = await create();
    const scope = { organizationId: orgA, stackId: stack.id };
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 13, minutes));
    const web = async () => (await listAppStackComponents(db(), scope)).find((c) => c.componentKey === "web")!;
    const since = async () => (await web()).unhealthySince?.getTime() ?? null;
    const read = (minutes: number, health: AppStackComponentHealth) =>
      recordAppStackComponentHealthTransactional(db(), { ...scope, observedAt: at(minutes), components: [{ componentKey: "web", health }] });
    // Backdate the stored times, as if that long had passed since the last change of health and since the trouble began.
    const ago = (minutes: number | null) => (minutes === null ? sql`NULL` : sql`now() - (${minutes}::int * interval '1 minute')`);
    const aged = (changedMinutesAgo: number, troubleMinutesAgo: number | null) =>
      db().execute(sql`UPDATE app_stack_components SET updated_at = ${ago(changedMinutesAgo)}, unhealthy_since = ${ago(troubleMinutesAgo)}
        WHERE stack_id = ${stack.id} AND component_key = 'web'`);

    // The first reading that is not healthy starts it, at the time the health changed.
    await read(1, "unhealthy");
    expect(await since()).toBe((await web()).updatedAt.getTime());

    // It has been going on for 8 minutes; the part recovers and fails again within the quiet period: the start is kept.
    await aged(8, 8);
    const began = (await since())!;
    await read(2, "healthy");
    expect(await since()).toBe(began);
    await read(3, "unhealthy");
    expect(await since()).toBe(began);

    // Healthy for 1 minute is not the quiet period: the trouble is not over.
    await read(4, "healthy");
    await aged(1, 8);
    await read(5, "healthy");
    expect(await since()).not.toBeNull();

    // Healthy for the quiet period: the next healthy reading ends it ...
    await aged(3, 8);
    await read(6, "healthy");
    expect(await since()).toBeNull();

    // ... and a part that fails after being healthy that long starts a new trouble, not the old one: even a stale start
    // that nothing cleared is not taken back.
    await aged(3, 8);
    await read(7, "unhealthy");
    expect(await since()).toBe((await web()).updatedAt.getTime());
    expect((await since())!).toBeGreaterThan(began);
  });

  it("only a reading that says the container is not up counts as trouble, and a row from before the column is dated by its last change (#361)", async () => {
    const { stack } = await create();
    const scope = { organizationId: orgA, stackId: stack.id };
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 14, minutes));
    const web = async () => (await listAppStackComponents(db(), scope)).find((c) => c.componentKey === "web")!;
    const read = (minutes: number, health: AppStackComponentHealth) =>
      recordAppStackComponentHealthTransactional(db(), { ...scope, observedAt: at(minutes), components: [{ componentKey: "web", health }] });

    // A deployment waiting for its readiness budget (`starting`) and a reading that could not be made (`unknown`) are
    // not trouble: nothing is dated, so a slow deployment does not look like a part that was down.
    await read(1, "starting");
    await read(2, "unknown");
    await read(3, "healthy");
    expect((await web()).unhealthySince).toBeNull();

    // `missing` and `stopped` are trouble as much as `unhealthy`.
    for (const [i, health] of (["missing", "stopped"] as const).entries()) {
      await db().execute(sql`UPDATE app_stack_components SET health = 'healthy', updated_at = now() - interval '10 minutes', unhealthy_since = NULL WHERE stack_id = ${stack.id}`);
      await read(4 + i, health);
      expect((await web()).unhealthySince).not.toBeNull();
    }

    // A component that was already not healthy when the column came (no start stored) is dated by its last change.
    await db().execute(sql`UPDATE app_stack_components SET health = 'unhealthy', updated_at = now() - interval '7 minutes', unhealthy_since = NULL WHERE stack_id = ${stack.id}`);
    const changed = (await web()).updatedAt.getTime();
    await read(7, "unhealthy");
    expect((await web()).unhealthySince?.getTime()).toBe(changed);
  });

  it("what an operation writes never starts the trouble of a component and ends the one that was stored (#361)", async () => {
    const { stack } = await create();
    const scope = { organizationId: orgA, stackId: stack.id };
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 15, minutes));
    const web = async () => (await listAppStackComponents(db(), scope)).find((c) => c.componentKey === "web")!;
    const read = (minutes: number, health: AppStackComponentHealth, byOperation: boolean) =>
      recordAppStackComponentHealthTransactional(db(), { ...scope, observedAt: at(minutes), byOperation, components: [{ componentKey: "web", health }] });
    // A trouble that began 8 minutes ago, whatever the part reads now.
    const troubled = (health: AppStackComponentHealth) =>
      db().execute(sql`UPDATE app_stack_components SET health = ${health}, updated_at = now() - interval '8 minutes', unhealthy_since = now() - interval '8 minutes'
        WHERE stack_id = ${stack.id} AND component_key = 'web'`);

    // A stop (every part `stopped`) is a state the operation set on purpose: it is no trouble, and it ends any before it.
    await read(1, "healthy", true);
    await read(2, "stopped", true);
    expect(await web()).toMatchObject({ health: "stopped", unhealthySince: null });
    await troubled("unhealthy");
    await read(3, "stopped", true);
    expect((await web()).unhealthySince).toBeNull();

    // The start that follows reads healthy: the trouble before the stop is not carried into the running application.
    await troubled("stopped");
    await read(4, "healthy", true);
    expect(await web()).toMatchObject({ health: "healthy", unhealthySince: null });

    // What an operation leaves not healthy (a start that did not come up) has no start of its own, so the next reading
    // dates it by when its health changed, as it does a row from before the column.
    await troubled("healthy");
    await read(5, "unhealthy", true);
    expect((await web()).unhealthySince).toBeNull();
    await read(6, "unhealthy", false);
    expect((await web()).unhealthySince?.getTime()).toBe((await web()).updatedAt.getTime());

    // A reading between operations still starts it.
    await troubled("healthy");
    await read(7, "unhealthy", false);
    expect((await web()).unhealthySince).not.toBeNull();
  });

  it("keeps what a reading said about the settings of a container, only when it said it (#172)", async () => {
    const { stack } = await create();
    const scope = { organizationId: orgA, stackId: stack.id };
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 11, minutes));
    const stored = async () => (await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.bodyCurrent]);
    expect(await stored()).toEqual([["cache", null], ["web", null]]);

    // A reading that says nothing (an executor of an earlier release) leaves the column as it was.
    await recordAppStackComponentHealthTransactional(db(), {
      ...scope,
      observedAt: at(1),
      components: [{ componentKey: "web", health: "healthy" }, { componentKey: "cache", health: "healthy" }],
    });
    expect(await stored()).toEqual([["cache", null], ["web", null]]);

    await recordAppStackComponentHealthTransactional(db(), {
      ...scope,
      observedAt: at(2),
      components: [
        { componentKey: "web", health: "healthy", bodyCurrent: false },
        { componentKey: "cache", health: "healthy", bodyCurrent: true },
      ],
    });
    expect(await stored()).toEqual([["cache", true], ["web", false]]);

    // A reading that says nothing keeps what was said before.
    await recordAppStackComponentHealthTransactional(db(), {
      ...scope,
      observedAt: at(3),
      components: [{ componentKey: "web", health: "unhealthy" }],
    });
    expect(await stored()).toEqual([["cache", true], ["web", false]]);

    // A reading taken before the last one never changes it, like the health it came with.
    await recordAppStackComponentHealthTransactional(db(), {
      ...scope,
      observedAt: at(2),
      components: [{ componentKey: "web", health: "healthy", bodyCurrent: true }],
    });
    expect(await stored()).toEqual([["cache", true], ["web", false]]);

    // The reading after a redeploy clears it, and a container that is not there says nothing is older (null).
    await recordAppStackComponentHealthTransactional(db(), {
      ...scope,
      observedAt: at(4),
      components: [
        { componentKey: "web", health: "healthy", bodyCurrent: true },
        { componentKey: "cache", health: "missing", bodyCurrent: null },
      ],
    });
    expect(await stored()).toEqual([["cache", null], ["web", true]]);
  });

  it("a reading never replaces a newer one of the same component; the same time or a later one does", async () => {
    const { stack } = await create();
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 10, minutes));
    const scope = { organizationId: orgA, stackId: stack.id };
    const write = (observedAt: Date, web: AppStackComponentHealth, cache: AppStackComponentHealth) =>
      recordAppStackComponentHealthTransactional(db(), {
        ...scope,
        observedAt,
        components: [
          { componentKey: "web", health: web },
          { componentKey: "cache", health: cache },
        ],
      });
    const stored = async () =>
      (await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.health, c.healthObservedAt?.toISOString() ?? null]);

    await write(at(5), "stopped", "stopped");
    // A reading taken before the stop settled is written after it.
    await write(at(3), "healthy", "healthy");
    expect(await stored()).toEqual([
      ["cache", "stopped", at(5).toISOString()],
      ["web", "stopped", at(5).toISOString()],
    ]);
    await write(at(6), "unhealthy", "unhealthy");
    await write(at(5), "healthy", "healthy");
    expect(await stored()).toEqual([
      ["cache", "unhealthy", at(6).toISOString()],
      ["web", "unhealthy", at(6).toISOString()],
    ]);
    // The same time is not older: two writes of one millisecond keep the later one.
    await write(at(6), "healthy", "starting");
    expect(await stored()).toEqual([
      ["cache", "starting", at(6).toISOString()],
      ["web", "healthy", at(6).toISOString()],
    ]);
  });

  it("records the size of the writable layer, a failed read moves the time only, and a measure never replaces a newer one (issue #47)", async () => {
    const { stack } = await create();
    const scope = { organizationId: orgA, stackId: stack.id };
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 3, 10, minutes));
    const stored = async () =>
      (await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.writableBytes, c.writableObservedAt?.toISOString() ?? null]);
    expect(await stored()).toEqual([["cache", null, null], ["web", null, null]]);

    await recordAppStackComponentWritableTransactional(db(), {
      ...scope,
      observedAt: at(5),
      components: [{ componentKey: "web", writableBytes: 9_663_676_416 }, { componentKey: "cache", writableBytes: null }, { componentKey: "ghost", writableBytes: 1 }],
    });
    expect(await stored()).toEqual([["cache", null, at(5).toISOString()], ["web", 9_663_676_416, at(5).toISOString()]]);

    // A read that failed keeps what was known and only says it was tried.
    await touchAppStackComponentWritableObservedTransactional(db(), { ...scope, observedAt: at(20), componentKeys: ["web", "cache", "ghost"] });
    expect(await stored()).toEqual([["cache", null, at(20).toISOString()], ["web", 9_663_676_416, at(20).toISOString()]]);

    // A measure taken before a newer one was stored is not written after it; the same time is not older.
    await recordAppStackComponentWritableTransactional(db(), { ...scope, observedAt: at(10), components: [{ componentKey: "web", writableBytes: 1 }] });
    await touchAppStackComponentWritableObservedTransactional(db(), { ...scope, observedAt: at(10), componentKeys: ["web"] });
    expect(await stored()).toEqual([["cache", null, at(20).toISOString()], ["web", 9_663_676_416, at(20).toISOString()]]);
    await recordAppStackComponentWritableTransactional(db(), { ...scope, observedAt: at(20), components: [{ componentKey: "web", writableBytes: 7 }] });
    expect(await stored()).toEqual([["cache", null, at(20).toISOString()], ["web", 7, at(20).toISOString()]]);

    // Health is not touched, and a measure of another application's component changes nothing here.
    expect((await listAppStackComponents(db(), scope)).map((c) => [c.health, c.healthObservedAt])).toEqual([["unknown", null], ["unknown", null]]);
    await recordAppStackComponentWritableTransactional(db(), { organizationId: orgB, stackId: stack.id, observedAt: at(30), components: [{ componentKey: "web", writableBytes: 99 }] });
    expect(await stored()).toEqual([["cache", null, at(20).toISOString()], ["web", 7, at(20).toISOString()]]);
  });

  it("lists the components whose layer is above the limit, of live applications only, with the name of the application (issue #47)", async () => {
    const one = await create();
    const two = await create();
    const gone = await create();
    const at = new Date(Date.UTC(2026, 11, 3, 11, 0));
    const record = (stackId: string, organizationId: string, web: number | null, cache: number | null) =>
      recordAppStackComponentWritableTransactional(db(), {
        organizationId,
        stackId,
        observedAt: at,
        components: [{ componentKey: "web", writableBytes: web }, { componentKey: "cache", writableBytes: cache }],
      });
    const LIMIT = 2 * 1024 ** 3;
    await record(one.stack.id, orgA, LIMIT + 1, LIMIT);
    await record(two.stack.id, orgA, null, 8 * 1024 ** 3);
    await record(gone.stack.id, orgA, 9 * 1024 ** 3, null);
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, gone.stack.id));
    const mine = (await listLargeAppStackWritableLayers(db(), { aboveBytes: LIMIT })).filter((row) =>
      [one.stack.id, two.stack.id, gone.stack.id].includes(row.stackId),
    );
    expect(mine).toEqual([
      { stackId: one.stack.id, stackName: one.stack.name, componentKey: "web", writableBytes: LIMIT + 1, observedAt: at },
      { stackId: two.stack.id, stackName: two.stack.name, componentKey: "cache", writableBytes: 8 * 1024 ** 3, observedAt: at },
    ].sort((a, b) => (a.stackId + a.componentKey).localeCompare(b.stackId + b.componentKey)));
    // The limit itself is not above it.
    expect((await listLargeAppStackWritableLayers(db(), { aboveBytes: 8 * 1024 ** 3 })).some((row) => row.stackId === two.stack.id)).toBe(false);
  });

  /**
   * What infra/linux/hp-restore-panel.sql leaves of a request in flight: its operation and its deployment closed, the stack
   * failed, and the target as the request wrote it. A request that changed the target is marked PANEL_RESTORED.
   */
  async function panelRestored(write: AppStackWriteResult): Promise<void> {
    await db().update(operations).set({ status: "failed" }).where(eq(operations.id, write.operation!.id));
    await db()
      .update(appStackDeployments)
      .set({ status: "failed", problem: "PANEL_RESTORED", endedAt: new Date() })
      .where(eq(appStackDeployments.id, write.deployment!.id));
    await db().update(appStacks).set({ status: "failed" }).where(eq(appStacks.id, write.stack.id));
  }

  it("takes back an upgrade or a rollback the panel restore marked, to what it replaced, and a second run changes nothing (issue #131)", async () => {
    await organization("org_sl_panel", true);
    const t = await template("sl-panel");
    const created = await create("org_sl_panel", { templateVersionId: t.versionId, components: ["web", "cache"], volumes: ["data"] });
    const scope = { organizationId: "org_sl_panel", stackId: created.stack.id };
    const rev1 = created.revision!;
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: created.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: null,
      appliedRevisionId: rev1.id,
    });
    let stack = await ready(created.stack.id);
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source panel v2", specVersion: 1, compiledSchema: {}, specHash: hex("panel v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const rows = async () => {
      const row = await stackOf(stack.id);
      return {
        stack: { desired: row.desiredRevisionId, applied: row.appliedRevisionId, version: row.templateVersionId, status: row.status },
        parameters: (await listAppStackParameters(db(), scope)).map((p) => [p.parameterKey, p.publicValue]),
        components: (await listAppStackComponents(db(), scope)).map((c) => [c.componentKey, c.appliedRevisionId]),
        quota: await quotaOf("rq_org_sl_panel").then((q) => [q.usedServices, q.usedCpuMilli, q.usedMemoryBytes]),
      };
    };
    const before = await rows();
    expect(before.quota).toEqual([2, 500, String(2 * 134217728)]);

    // An upgrade to a smaller plan with other parameters is in flight when the copy is made: the target is the new one.
    const upgrade = await enqueue(stack, "stack.upgrade", {
      plan: { templateVersionId: v2.version.id, components: ["web"], volumes: ["data", "logs"], parameters: [{ parameterKey: "title", value: "Second" }] },
    });
    await panelRestored(upgrade);
    expect(await rows()).toMatchObject({ stack: { desired: upgrade.revision!.id, version: v2.version.id, status: "failed" } });
    expect(await rows()).not.toEqual(before);

    expect(await takeBackAppStacksOfPanelRestoreTransactional(db())).toEqual({ takenBack: 1, kept: 0, failed: [] });
    // The target, its version, the parameters, the components and the quota are those from before the request.
    expect(await rows()).toEqual({ ...before, stack: { ...before.stack, status: "failed" } });
    expect(await getAppStackDeployment(db(), { organizationId: scope.organizationId, deploymentId: upgrade.deployment!.id })).toMatchObject({
      status: "failed",
      problem: "OPERATION_INTERRUPTED",
      revisionId: upgrade.revision!.id,
    });
    expect(await keysOf(stack.id)).toMatchObject({ components: ["cache", "web"], volumes: ["data", "logs"], revisions: 2 });
    // A second run finds no mark and writes nothing.
    const settled = await rows();
    expect(await takeBackAppStacksOfPanelRestoreTransactional(db())).toEqual({ takenBack: 0, kept: 0, failed: [] });
    expect(await rows()).toEqual(settled);

    // A rollback from an applied second revision goes back to that revision.
    stack = await ready(stack.id);
    const second = await enqueue(stack, "stack.upgrade", {
      plan: { templateVersionId: v2.version.id, components: ["web", "worker"], parameters: [{ parameterKey: "title", value: "Second" }] },
    });
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: second.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: "running",
      appliedRevisionId: second.revision!.id,
    });
    stack = await ready(stack.id);
    const applied = await rows();
    const rollback = await enqueue(stack, "stack.rollback", { plan: { templateVersionId: t.versionId, components: ["web", "cache"] } });
    await panelRestored(rollback);
    expect(await rows()).not.toEqual({ ...applied, stack: { ...applied.stack, status: "failed" } });
    expect(await takeBackAppStacksOfPanelRestoreTransactional(db())).toEqual({ takenBack: 1, kept: 0, failed: [] });
    expect(await rows()).toEqual({ ...applied, stack: { ...applied.stack, status: "failed" } });
    expect((await stackOf(stack.id)).desiredRevisionId).toBe(second.revision!.id);
  });

  it("leaves the target alone when a web address needs a part only the new revision has, and still rewrites the mark (issue #131)", async () => {
    const t = await template("sl-panel-address");
    const created = await create(orgA, { templateVersionId: t.versionId });
    const scope = { organizationId: orgA, stackId: created.stack.id };
    await updateAppStackDeploymentTransactional(db(), {
      ...scope,
      deploymentId: created.deployment!.id,
      deploymentStatus: "succeeded",
      problem: null,
      stackStatus: null,
      appliedRevisionId: created.revision!.id,
    });
    const live = await ready(created.stack.id);
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source panel address v2", specVersion: 1, compiledSchema: {}, specHash: hex("panel address v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const adding = await enqueue(live, "stack.upgrade", {
      plan: { templateVersionId: v2.version.id, components: ["web", "cache", "api"], ingress: [{ componentKey: "api", port: 9000 }] },
    });
    await domain(live, "api.panel.example", "api", 9000);
    await panelRestored(adding);

    expect(await takeBackAppStacksOfPanelRestoreTransactional(db())).toEqual({ takenBack: 0, kept: 1, failed: [] });
    expect(await stackOf(live.id)).toMatchObject({ status: "failed", desiredRevisionId: adding.revision!.id, templateVersionId: v2.version.id });
    expect((await listAppStackComponents(db(), scope)).map((c) => c.componentKey)).toEqual(["api", "cache", "web"]);
    expect(await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: adding.deployment!.id })).toMatchObject({
      status: "failed",
      problem: "OPERATION_INTERRUPTED",
    });
    expect(await takeBackAppStacksOfPanelRestoreTransactional(db())).toEqual({ takenBack: 0, kept: 0, failed: [] });
  });

  it("an application that cannot be taken back is reported by id and code, keeps its mark for the next start, and stops no other (issue #131)", async () => {
    const t = await template("sl-panel-failing");
    const installed: { id: string; before: string; deployment: string }[] = [];
    for (let i = 0; i < 2; i += 1) {
      const created = await create(orgA, { templateVersionId: t.versionId });
      await updateAppStackDeploymentTransactional(db(), {
        organizationId: orgA,
        stackId: created.stack.id,
        deploymentId: created.deployment!.id,
        deploymentStatus: "succeeded",
        problem: null,
        stackStatus: null,
        appliedRevisionId: created.revision!.id,
      });
      installed.push({ id: (await ready(created.stack.id)).id, before: created.revision!.id, deployment: "" });
    }
    const v2 = await addAppTemplateVersion(db(), {
      templateId: t.templateId,
      createdBy: null,
      version: { source: "source panel failing v2", specVersion: 1, compiledSchema: {}, specHash: hex("panel failing v2") },
    });
    await updateAppTemplate(db(), { templateId: t.templateId, defaultVersionId: v2.version.id });
    const upgraded: { id: string; before: string; after: string; deployment: string }[] = [];
    for (const app of installed) {
      const write = await enqueue(await ready(app.id), "stack.upgrade", { plan: { templateVersionId: v2.version.id, components: ["web"] } });
      await panelRestored(write);
      upgraded.push({ ...app, after: write.revision!.id, deployment: write.deployment!.id });
    }
    // Applications are taken in the order of their ids, so the one that fails is the one that sorts first.
    const [one, two] = upgraded.sort((a, b) => a.id.localeCompare(b.id));
    await db().execute(
      sql.raw(`CREATE FUNCTION sl_panel_blocked() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$`),
    );
    await db().execute(
      sql.raw(
        `CREATE TRIGGER sl_panel_blocked BEFORE DELETE ON app_stack_parameters FOR EACH ROW WHEN (OLD.stack_id = '${one!.id}') EXECUTE FUNCTION sl_panel_blocked()`,
      ),
    );
    try {
      const result = await takeBackAppStacksOfPanelRestoreTransactional(db());
      expect(result).toMatchObject({ takenBack: 1, kept: 0 });
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]).toEqual({ stackId: one!.id, code: expect.stringMatching(/^[A-Z0-9_]{1,64}$/) });
      // The next application was taken back; the failing one is as it was, mark included, so the next start tries again.
      expect(await stackOf(two!.id)).toMatchObject({ desiredRevisionId: two!.before, templateVersionId: t.versionId });
      expect(await stackOf(one!.id)).toMatchObject({ desiredRevisionId: one!.after, templateVersionId: v2.version.id });
      expect((await db().select().from(appStackDeployments).where(eq(appStackDeployments.id, one!.deployment)))[0]).toMatchObject({
        problem: "PANEL_RESTORED",
      });
      expect((await db().select().from(appStackDeployments).where(eq(appStackDeployments.id, two!.deployment)))[0]).toMatchObject({
        problem: "OPERATION_INTERRUPTED",
      });
    } finally {
      await db().execute(sql.raw("DROP TRIGGER sl_panel_blocked ON app_stack_parameters"));
      await db().execute(sql.raw("DROP FUNCTION sl_panel_blocked()"));
    }
    expect(await takeBackAppStacksOfPanelRestoreTransactional(db())).toEqual({ takenBack: 1, kept: 0, failed: [] });
    expect(await stackOf(one!.id)).toMatchObject({ desiredRevisionId: one!.before, templateVersionId: t.versionId });
  });

  it("boot repair: busy stacks without an active operation fail, their deployments are interrupted, locked ones are untouched", async () => {
    await repairOrphanedAppStackStatusesTransactional(db());
    const orphan = await create();
    await db().update(operations).set({ status: "failed" }).where(eq(operations.id, orphan.operation!.id));
    const deleting = await enqueue(await ready((await create()).stack.id), "stack.delete");
    await db().update(operations).set({ status: "failed" }).where(eq(operations.id, deleting.operation!.id));
    const locked = await create();

    expect(await repairOrphanedAppStackStatusesTransactional(db())).toBe(2);
    expect((await stackOf(orphan.stack.id)).status).toBe("failed");
    expect((await stackOf(deleting.stack.id)).status).toBe("delete_failed");
    expect((await stackOf(locked.stack.id)).status).toBe("queued");
    const interrupted = await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: orphan.deployment!.id });
    expect(interrupted).toMatchObject({ status: "failed", problem: "OPERATION_INTERRUPTED" });
    expect(interrupted?.endedAt).toBeInstanceOf(Date);
    expect((await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: locked.deployment!.id }))?.status).toBe("queued");
    expect(await repairOrphanedAppStackStatusesTransactional(db())).toBe(0);
  });

  it("boot repair writes only transitions the table allows: stopping becomes unknown", async () => {
    await repairOrphanedAppStackStatusesTransactional(db());
    const orphans: [AppStackStatus, string][] = [];
    for (const status of APP_STACK_BUSY_STATUSES) orphans.push([status, (await ready((await create()).stack.id, status)).id]);
    expect(await repairOrphanedAppStackStatusesTransactional(db())).toBe(APP_STACK_BUSY_STATUSES.length);
    const repaired = await Promise.all(orphans.map(async ([from, id]) => [from, (await stackOf(id)).status] as const));
    expect(repaired.filter(([from, to]) => !canTransitionAppStack(from, to))).toEqual([]);
    expect(repaired).toContainEqual(["stopping", "unknown"]);
  });

  describe("repair of an application left busy, with an age bound (issue #94)", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const touch = (stackId: string, at: Date) => db().update(appStacks).set({ updatedAt: at }).where(eq(appStacks.id, stackId));
    /** A delete whose operation ended without its settle step: the application keeps `deleting`, nothing is in flight. */
    async function orphanedDelete(updatedAt: Date) {
      const deleting = await enqueue(await ready((await create()).stack.id), "stack.delete");
      await db().update(operations).set({ status: "cancelled" }).where(eq(operations.id, deleting.operation!.id));
      await touch(deleting.stack.id, updatedAt);
      return deleting;
    }

    it("repairs only the applications whose last change is older than the bound", async () => {
      await repairOrphanedAppStackStatusesTransactional(db());
      const old = await orphanedDelete(minutesAgo(10));
      const fresh = await orphanedDelete(minutesAgo(1));

      expect(await repairOrphanedAppStackStatusesTransactional(db(), minutesAgo(5))).toBe(1);
      expect((await stackOf(old.stack.id)).status).toBe("delete_failed");
      expect((await stackOf(fresh.stack.id)).status).toBe("deleting");
      expect((await getAppStackDeployment(db(), { organizationId: orgA, deploymentId: old.deployment!.id }))?.status).toBe("failed");

      // A delete is accepted again on the repaired application, and still refused on the one left alone.
      expect((await enqueue(await stackOf(old.stack.id), "stack.delete")).stack.status).toBe("deleting");
      await expect(enqueue(await stackOf(fresh.stack.id), "stack.delete")).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    });

    it("the boot, which gives no bound, repairs a fresh one too", async () => {
      await repairOrphanedAppStackStatusesTransactional(db());
      const fresh = await orphanedDelete(new Date());
      expect(await repairOrphanedAppStackStatusesTransactional(db())).toBe(1);
      expect((await stackOf(fresh.stack.id)).status).toBe("delete_failed");
    });

    it("never touches an application with an operation in flight, whatever its age", async () => {
      await repairOrphanedAppStackStatusesTransactional(db());
      const fresh = await orphanedDelete(minutesAgo(1));
      const held: AppStackRow[] = [];
      for (const status of ["queued", "processing", "accepted", "reconciling", "unknown"] as const) {
        const deleting = await enqueue(await ready((await create()).stack.id), "stack.delete");
        await db().update(operations).set({ status }).where(eq(operations.id, deleting.operation!.id));
        await touch(deleting.stack.id, minutesAgo(600));
        held.push(deleting.stack);
      }

      expect(await repairOrphanedAppStackStatusesTransactional(db(), minutesAgo(5))).toBe(0);
      for (const stack of held) expect((await stackOf(stack.id)).status).toBe("deleting");
      expect((await stackOf(fresh.stack.id)).status).toBe("deleting");
    });
  });

  it("pages stacks and deployments by keyset, newest first", async () => {
    await organization("org_sl_pages");
    for (let i = 0; i < 5; i += 1) await create("org_sl_pages", { draft: true });
    const all = await listAppStacks(db(), { organizationId: "org_sl_pages", limit: 100 });
    expect(all).toHaveLength(5);
    const order = [...all].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    expect(all.map((s) => s.id)).toEqual(order.map((s) => s.id));
    const paged: AppStackRow[] = [];
    for (let page = await listAppStacks(db(), { organizationId: "org_sl_pages", limit: 2 }); page.length > 0; ) {
      paged.push(...page);
      const last = page[page.length - 1]!;
      page = await listAppStacks(db(), { organizationId: "org_sl_pages", limit: 2, after: { createdAt: last.createdAt, id: last.id } });
    }
    expect(paged.map((s) => s.id)).toEqual(all.map((s) => s.id));

    let stack = await ready((await create("org_sl_pages")).stack.id);
    for (const kind of ["stack.restart", "stack.stop", "stack.start"] as const) {
      await enqueue(stack, kind);
      stack = await ready(stack.id, kind === "stack.stop" ? "stopped" : "running");
    }
    const scope = { organizationId: "org_sl_pages", stackId: stack.id };
    const deployments = await listAppStackDeployments(db(), { ...scope, limit: 100 });
    expect(deployments).toHaveLength(4);
    const pagedDeployments = [...(await listAppStackDeployments(db(), { ...scope, limit: 3 }))];
    const last = pagedDeployments[2]!;
    pagedDeployments.push(...(await listAppStackDeployments(db(), { ...scope, limit: 3, after: { startedAt: last.startedAt, id: last.id } })));
    expect(pagedDeployments.map((d) => d.id)).toEqual(deployments.map((d) => d.id));
  });

  it("scopes every read and write by organization", async () => {
    const created = await create();
    const stack = created.stack;
    const foreign = { organizationId: orgB, stackId: stack.id };
    expect(await getAppStack(db(), foreign)).toBeNull();
    expect(await getAppStackRevision(db(), { ...foreign, revisionId: created.revision!.id })).toBeNull();
    expect(await listAppStackRevisions(db(), foreign)).toEqual([]);
    expect(await listAppStackParameters(db(), foreign)).toEqual([]);
    expect(await listAppStackComponents(db(), foreign)).toEqual([]);
    expect(await listAppStackVolumes(db(), { ...foreign, includeDeleted: true })).toEqual([]);
    expect(await getAppStackDeployment(db(), { organizationId: orgB, deploymentId: created.deployment!.id })).toBeNull();
    expect(await listAppStackDeployments(db(), { ...foreign, limit: 100 })).toEqual([]);
    expect((await listAppStacks(db(), { organizationId: orgB, limit: 100 })).map((s) => s.id)).not.toContain(stack.id);
    await expect(enqueue({ ...stack, organizationId: orgB }, "stack.stop")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      updateAppStackDeploymentTransactional(db(), {
        ...foreign,
        deploymentId: created.deployment!.id,
        deploymentStatus: "failed",
        problem: null,
        stackStatus: null,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await listAppStackRevisions(db(), { organizationId: orgA, stackId: stack.id })).map((r) => r.revisionNumber)).toEqual([1]);
  });

  it("finds the organization's active Dedicated allocation and lists stacks by status across organizations", async () => {
    expect(await findAppStackAllocation(db(), orgA)).toEqual({ id: ALLOC[orgA], hostId: "hst_sl" });
    await db().insert(organizations).values({ id: "org_sl_none", platformInstallationId: "pin_sl", name: "none", slug: "org-sl-none" });
    await db().insert(hostAllocations).values({ id: "alloc_sl_none", hostId: "hst_sl", organizationId: "org_sl_none", status: "suspended" });
    expect(await findAppStackAllocation(db(), "org_sl_none")).toBeNull();

    const a = await ready((await create(orgA)).stack.id, "unknown");
    const b = await ready((await create(orgB)).stack.id, "unknown");
    const unknown = await listAppStacksByStatus(db(), { statuses: ["unknown"], limit: 100 });
    expect(unknown.map((s) => s.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(unknown.every((s) => s.status === "unknown")).toBe(true);
    expect(await listAppStacksByStatus(db(), { statuses: [], limit: 100 })).toEqual([]);
  });
});
