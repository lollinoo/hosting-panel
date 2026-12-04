import { readFileSync } from "node:fs";
import type {
  AppStackStatus,
  AppStackStatusIpcResult,
  AppStackWritableSizesIpcResult,
  ApprovedStackPlan,
  ApprovedStackPlanV1,
} from "@hosting-panel/contracts";
import {
  and,
  appStackComponents,
  appStackBackups,
  appStackDeployments,
  appStackDomains,
  appStackLinks,
  appStackRevisions,
  appStacks,
  appTemplates,
  appTemplateVersions,
  auditEvents,
  createDatabaseClient,
  eq,
  hostAllocations,
  hosts,
  listLargeAppStackWritableLayers,
  operations,
  organizations,
  outboxEvents,
  platformInstallations,
  recordAppStackComponentHealthTransactional,
  sql,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { APP_STACK_EXECUTOR_METHODS, type CertificateStatusReport, type DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readAppStackAlerts } from "../src/app-stacks/app-stack-alerts.js";
import { APP_STACK_LINK_RETRY_BATCH, AppStackLinksApplier } from "../src/app-stacks/app-stack-links-applier.js";
import { AppStackObserverService } from "../src/app-stacks/app-stack-observer.service.js";
import {
  APP_STACK_MEASURE_BATCH,
  APP_STACK_MEASURE_EVERY_MS,
  APP_STACK_OBSERVE_BATCH,
  APP_STACK_ROUTE_REFRESH_INTERVAL_MS,
  appStackAddressesHash,
  appStackDisplayStatus,
  appStackRoutePlan,
  appStackRoutesHash,
} from "../src/app-stacks/app-stack-runtime-policy.js";
import type { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { DnsLookup } from "../src/sites/dns-check.js";
import { certRetryAt, nextDnsCheckAt } from "../src/sites/domain-policy.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

// RT6: the observer reads health, runs the stack DNS/ACME machine and queues a system route refresh; it never mutates a
// container and never writes app_stacks.status itself.
const NOW = new Date("2026-11-22T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const ORG = "org_obs";
const ALLOC = "alloc_obs";
const IPV4 = "10.0.0.71";
const PLAN = JSON.parse(
  readFileSync(new URL("../../../packages/contracts/test/fixtures/app-stack-notes-demo/plan.json", import.meta.url), "utf8"),
) as ApprovedStackPlanV1;

interface Seeded {
  readonly id: string;
  readonly revisionId: string;
  readonly plan: ApprovedStackPlan;
}

describe("AppStackObserverService (PGlite)", () => {
  let client: DatabaseClient;
  const db = (): HostingPanelDatabase => client.db;
  let counter = 0;
  let calls: { method: string; stackId?: string }[];
  let failing: Set<string>;
  /** A promise it returns holds the read until it settles. */
  let onStatusRead: () => void | Promise<void>;
  let cache: "running" | "stopped" | "missing";
  let appHealth: "healthy" | "unhealthy";
  /** The `app` container's command check has not finished its first run (#365), and the restart count of its container (#367). */
  let appNotRun: boolean;
  let appRestarts: number;
  /** What a reading says of the settings of each container (#172); a key left out is a reading that says nothing. */
  let settings: Record<string, boolean>;
  let report: CertificateStatusReport;
  let reportFails: boolean;
  let answers: Map<string, { a: string[]; aaaa: string[] }>;
  let lookups: string[];
  /** The `failuresSince` of every certificate read. */
  let askedSince: string[];
  let triggerAsync: ReturnType<typeof vi.fn>;
  /** What the Engine answers for the writable layers of a stack, by stack id (issue #47); a stack not here has no container. */
  let sizes: Map<string, AppStackWritableSizesIpcResult["components"]>;
  let sizesFail: Set<string>;
  /** A promise it returns holds the size read until it settles. */
  let onSizesRead: () => void | Promise<void>;
  /** The jobs the executor was told to discard the archive of, and whether it refuses (#357). */
  let discarded: string[];
  let discardFails: boolean;

  const bodyOf = (key: string): { bodyCurrent?: boolean } => (key in settings ? { bodyCurrent: settings[key]! } : {});
  const observation = (stackId: string): AppStackStatusIpcResult => {
    const base = { probe: "passed", componentHash: null, revisionId: null, startedAt: null, restartCount: 0, oomKilled: false } as const;
    return {
      stackId,
      observedAt: NOW.toISOString(),
      components: [
        {
          ...base,
          componentKey: "app",
          state: "running",
          health: appNotRun ? "unhealthy" : appHealth,
          exitCode: null,
          restartCount: appRestarts,
          ...(appNotRun ? { probe: "not_run" as const } : {}),
          ...bodyOf("app"),
        },
        ...(cache === "running" ? [{ ...base, componentKey: "cache", state: "running", health: "healthy", exitCode: null, ...bodyOf("cache") } as const] : []),
        ...(cache === "stopped" ? [{ ...base, componentKey: "cache", state: "exited", health: "stopped", exitCode: 1, ...bodyOf("cache") } as const] : []),
      ],
      networks: { internal: true, edge: true },
      volumes: ["data"],
      routes: { published: false, hostnames: [] },
    };
  };

  const executor = (): DockerExecutorPort =>
    ({
      ...Object.fromEntries(
        APP_STACK_EXECUTOR_METHODS.map((method) => [
          method,
          () => {
            calls.push({ method });
            return Promise.reject(new Error("unexpected call"));
          },
        ]),
      ),
      getAppStackStatus: (req: { stackId: string }) => {
        calls.push({ method: "getAppStackStatus", stackId: req.stackId });
        const held = onStatusRead();
        const read = () => (failing.has(req.stackId) ? Promise.reject(new Error("engine down")) : Promise.resolve(observation(req.stackId)));
        return held ? held.then(read) : read();
      },
      getAppStackWritableSizes: (req: { stackId: string }) => {
        calls.push({ method: "getAppStackWritableSizes", stackId: req.stackId });
        const held = onSizesRead();
        const read = () =>
          sizesFail.has(req.stackId)
            ? Promise.reject(new Error("engine down"))
            : Promise.resolve({ components: sizes.get(req.stackId) ?? [] });
        return held ? held.then(read) : read();
      },
      isRuntimeAvailable: true,
      // Only an applier given to the test asks it: every link is attached.
      syncAppStackLinks: (req: { stackId: string; consumerStackIds: string[] }) => {
        calls.push({ method: "syncAppStackLinks", stackId: req.stackId });
        const links = req.consumerStackIds.map((consumerStackId) => ({ consumerStackId, outcome: "connected" }));
        return Promise.resolve({ container: true, links, disconnected: [] });
      },
      backups: (req: { action: string; jobId: string }) => {
        calls.push({ method: "backups" });
        if (discardFails) return Promise.reject(new Error("executor down"));
        discarded.push(req.jobId);
        return Promise.resolve({ discarded: true });
      },
      getCertificateStatus: (req: { failuresSince: string }) => {
        calls.push({ method: "getCertificateStatus" });
        askedSince.push(req.failuresSince);
        return reportFails ? Promise.reject(new Error("proxy down")) : Promise.resolve(report);
      },
    }) as unknown as DockerExecutorPort;

  const dns: DnsLookup = {
    lookup: (hostname) => {
      lookups.push(hostname);
      return Promise.resolve(answers.get(hostname) ?? { a: [IPV4], aaaa: [] });
    },
  };

  const observer = (config: Partial<ControlPlaneRuntimeConfig> = {}) =>
    new AppStackObserverService(
      client,
      executor(),
      dns,
      { runtimeBackend: "local-simulator", domainReconcileIntervalMs: null, ...config } as ControlPlaneRuntimeConfig,
      { triggerAsync } as unknown as OutboxWorkerService,
    );

  const statusReads = () => calls.filter((c) => c.method === "getAppStackStatus").map((c) => c.stackId);
  const sizeReads = () => calls.filter((c) => c.method === "getAppStackWritableSizes").map((c) => c.stackId);
  const mutatingCalls = () =>
    calls.filter((c) => c.method !== "getAppStackStatus" && c.method !== "getAppStackWritableSizes" && c.method !== "getCertificateStatus");

  async function seedStack(input: {
    status: AppStackStatus;
    observedAt?: Date | null;
    applied?: boolean;
    desiredDiffers?: boolean;
    routesHash?: string | null;
    domains?: readonly Partial<typeof appStackDomains.$inferInsert>[];
    ingress?: ApprovedStackPlan["ingress"];
    /** Keeps only this component of the fixture plan, with no volume and no address: a database that can be linked. */
    only?: string;
    /** A plan stored before the mark of a platform feature was refused (issue #135): the mark is in a value of `app`. */
    mark?: string;
    /** A version 2 plan whose components of these keys run the `standard` profile and the others the `strict` one (issue #47). */
    standard?: readonly string[];
    /** The last measure of the writable layer of every component: its time and, for the keys named, its size. */
    measured?: { readonly at: Date | null; readonly bytes?: Readonly<Record<string, number | null>> };
  }): Promise<Seeded> {
    counter += 1;
    const id = `stk_obs_${String(counter).padStart(3, "0")}`;
    const revisionId = `astr_obs_${String(counter)}`;
    const full = { ...PLAN, stackId: id, organizationId: ORG, hostAllocationId: ALLOC, templateVersionId: "atv_obs1", revisionId };
    const unmarked: ApprovedStackPlan =
      input.only !== undefined
        ? { ...full, components: full.components.filter((c) => c.key === input.only), volumes: [], ingress: [] }
        : {
            ...full,
            // Another entry point: its component gets the health check every ingress target has.
            ...(input.ingress
              ? {
                  ingress: input.ingress,
                  components: PLAN.components.map((c) => {
                    const port = input.ingress!.find((i) => i.componentKey === c.key)?.port;
                    return c.healthcheck === null && port !== undefined
                      ? { ...c, healthcheck: { kind: "tcp" as const, port, intervalSeconds: 15, timeoutSeconds: 3 } }
                      : c;
                  }),
                }
              : {}),
          };
    const marked: ApprovedStackPlan =
      input.mark === undefined
        ? unmarked
        : {
            ...unmarked,
            components: unmarked.components.map((c) => (c.key === "app" ? { ...c, environment: [...c.environment, { name: "NOTE", value: `hello ${input.mark!}` }] } : c)),
          };
    const plan: ApprovedStackPlan =
      input.standard === undefined
        ? marked
        : ({
            ...marked,
            schemaVersion: 2,
            components: marked.components.map((c) => ({ ...c, profile: input.standard!.includes(c.key) ? "standard" : "strict", secretEnvironment: [] })),
          } as ApprovedStackPlan);
    await db()
      .insert(appStacks)
      .values({
        id,
        organizationId: ORG,
        hostAllocationId: ALLOC,
        templateId: "atpl_obs",
        templateVersionId: "atv_obs1",
        name: `Stack ${String(counter)}`,
        status: input.status,
        appliedRoutesHash: input.routesHash ?? null,
        deletedAt: input.status === "deleted" ? NOW : null,
      });
    const revision = (rid: string, n: number) => ({
      id: rid,
      stackId: id,
      organizationId: ORG,
      revisionNumber: n,
      templateVersionId: "atv_obs1",
      plan: { ...plan, revisionId: rid },
      planHash: plan.planHash,
      componentCount: 2,
      cpuMilli: 1500,
      memoryBytes: 805_306_368,
    });
    await db().insert(appStackRevisions).values(revision(revisionId, 1));
    if (input.desiredDiffers) await db().insert(appStackRevisions).values(revision(`${revisionId}_b`, 2));
    const applied = input.applied === false ? null : revisionId;
    await db()
      .update(appStacks)
      .set({ appliedRevisionId: applied, desiredRevisionId: input.desiredDiffers ? `${revisionId}_b` : revisionId })
      .where(eq(appStacks.id, id));
    const observedAt = input.observedAt === undefined ? at(-1) : input.observedAt;
    for (const componentKey of ["app", "cache"]) {
      await db()
        .insert(appStackComponents)
        .values({
          stackId: id,
          organizationId: ORG,
          componentKey,
          health: "healthy",
          healthObservedAt: observedAt,
          appliedRevisionId: applied,
          ...(input.measured === undefined
            ? {}
            : { writableObservedAt: input.measured.at, writableBytes: input.measured.bytes?.[componentKey] ?? null }),
        });
    }
    for (const [i, domain] of (input.domains ?? []).entries()) {
      await db()
        .insert(appStackDomains)
        .values({
          id: `sdom_obs_${String(counter)}_${String(i)}`,
          stackId: id,
          organizationId: ORG,
          componentKey: "app",
          internalPort: 8080,
          hostname: `h${String(counter)}-${String(i)}.example.com`,
          dnsNextCheckAt: at(60),
          ...domain,
        });
    }
    return { id, revisionId, plan };
  }

  async function insertOperation(
    stackId: string,
    status: "unknown" | "failed" | "succeeded",
    completedAt: Date | null,
    kind: "stack.deploy" | "stack.stop" | "stack.prune" | "stack.download" = "stack.deploy",
    submittedAt: Date = at(-30),
  ) {
    counter += 1;
    await db()
      .insert(operations)
      .values({
        id: `op_obs_${String(counter)}`,
        organizationId: ORG,
        kind,
        status,
        resourceType: "stack",
        resourceId: stackId,
        lockKey: `stack:${stackId}`,
        submittedAt,
        completedAt,
      });
  }

  const health = (stackId: string) =>
    db()
      .select({ componentKey: appStackComponents.componentKey, health: appStackComponents.health, healthObservedAt: appStackComponents.healthObservedAt })
      .from(appStackComponents)
      .where(eq(appStackComponents.stackId, stackId))
      .orderBy(appStackComponents.componentKey);
  const layers = (stackId: string) =>
    db()
      .select({ componentKey: appStackComponents.componentKey, bytes: appStackComponents.writableBytes, at: appStackComponents.writableObservedAt })
      .from(appStackComponents)
      .where(eq(appStackComponents.stackId, stackId))
      .orderBy(appStackComponents.componentKey);
  const bodies = async (stackId: string) =>
    (
      await db()
        .select({ componentKey: appStackComponents.componentKey, bodyCurrent: appStackComponents.bodyCurrent })
        .from(appStackComponents)
        .where(eq(appStackComponents.stackId, stackId))
        .orderBy(appStackComponents.componentKey)
    ).map((c) => [c.componentKey, c.bodyCurrent]);
  /** A reading carries the pass's clock plus the time the pass had run when it was taken: a few milliseconds in a test. */
  const stampedAt = (stamp: Date | null, from: Date) => stamp !== null && stamp.getTime() >= from.getTime() && stamp.getTime() - from.getTime() < 10_000;
  const domainRow = async (hostname: string) =>
    (await db().select().from(appStackDomains).where(eq(appStackDomains.hostname, hostname)))[0]!;
  const deploys = (stackId: string) =>
    db().select().from(operations).where(and(eq(operations.resourceId, stackId), eq(operations.kind, "stack.deploy"), eq(operations.status, "queued")));
  // audit_events is append-only: every query is scoped to a target created by its own test.
  const audits = (targetId: string, action?: string) =>
    db()
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.targetId, targetId), action === undefined ? undefined : eq(auditEvents.action, action)));

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await db().insert(platformInstallations).values({ id: "pin_obs", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_obs",
      platformInstallationId: "pin_obs",
      name: "obs-host",
      hostname: "panel.obs.test",
      ipv4Address: IPV4,
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values({ id: ORG, platformInstallationId: "pin_obs", name: "Obs", slug: "obs" });
    await db().insert(hostAllocations).values({ id: ALLOC, hostId: "hst_obs", organizationId: ORG, status: "active" });
    await db().insert(appTemplates).values({ id: "atpl_obs", slug: "obs-notes", name: "Notes", category: "web" });
    await db().insert(appTemplateVersions).values({
      id: "atv_obs1",
      templateId: "atpl_obs",
      versionNumber: 1,
      source: "x",
      specVersion: 1,
      compiledSchema: {},
      specHash: "a".repeat(64),
    });
  }, 120_000);

  beforeEach(() => {
    calls = [];
    failing = new Set();
    onStatusRead = () => undefined;
    cache = "stopped";
    appHealth = "healthy";
    appNotRun = false;
    appRestarts = 0;
    settings = {};
    report = { acmeEnabled: true, trusted: true, readable: true, certificates: [], failures: [] };
    reportFails = false;
    answers = new Map();
    lookups = [];
    askedSince = [];
    triggerAsync = vi.fn();
    sizes = new Map();
    sizesFail = new Set();
    onSizesRead = () => undefined;
    discarded = [];
    discardFails = false;
  });

  afterEach(async () => {
    await db().delete(appStackBackups);
    await db().delete(appStacks);
    await db().delete(outboxEvents);
    await db().delete(operations);
  });

  afterAll(async () => {
    await client.close();
  });

  describe("health pass", () => {
    it("reads only running, degraded, failed and unknown stacks with no active operation, oldest observation first", async () => {
      const running = await seedStack({ status: "running", observedAt: at(-1) });
      const degraded = await seedStack({ status: "degraded", observedAt: at(-30) });
      const failed = await seedStack({ status: "failed", observedAt: null });
      const unknown = await seedStack({ status: "unknown", observedAt: at(-10) });
      const skipped = [
        await seedStack({ status: "stopped", observedAt: null }),
        await seedStack({ status: "draft", observedAt: null, applied: false }),
        await seedStack({ status: "updating", observedAt: null }),
        await seedStack({ status: "deleted", observedAt: null }),
      ];
      const locked = await seedStack({ status: "running", observedAt: null });
      await insertOperation(locked.id, "unknown", null);

      await observer().reconcileOnce(NOW);

      expect(statusReads()).toEqual([failed.id, degraded.id, unknown.id, running.id]);
      const read = await health(running.id);
      expect(read.map((c) => [c.componentKey, c.health])).toEqual([
        ["app", "healthy"],
        ["cache", "stopped"],
      ]);
      expect(read.map((c) => stampedAt(c.healthObservedAt, NOW))).toEqual([true, true]);
      for (const stack of [...skipped, locked]) expect((await health(stack.id)).map((c) => c.healthObservedAt)).toEqual([null, null]);
      expect(mutatingCalls()).toEqual([]);
      expect((await db().select({ id: appStacks.id, status: appStacks.status }).from(appStacks).where(eq(appStacks.id, failed.id)))[0]!.status).toBe("failed");
    });

    it(`reads at most ${String(APP_STACK_OBSERVE_BATCH)} stacks per pass, so the next pass reaches the rest`, async () => {
      const stacks: Seeded[] = [];
      for (let i = 0; i < APP_STACK_OBSERVE_BATCH + 2; i += 1) stacks.push(await seedStack({ status: "running", observedAt: at(-60 + i) }));

      await observer().reconcileOnce(NOW);
      expect(statusReads()).toEqual(stacks.slice(0, APP_STACK_OBSERVE_BATCH).map((s) => s.id));

      calls = [];
      await observer().reconcileOnce(at(1));
      expect(statusReads()).toHaveLength(APP_STACK_OBSERVE_BATCH);
      expect(statusReads().slice(0, 2)).toEqual(stacks.slice(APP_STACK_OBSERVE_BATCH).map((s) => s.id));
    });

    it("starts no read once the pass has run for 45 seconds", async () => {
      const stacks = [await seedStack({ status: "running", observedAt: at(-3) }), await seedStack({ status: "running", observedAt: at(-2) })];
      await seedStack({ status: "running", observedAt: at(-1) });
      let clock = Date.now();
      const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      onStatusRead = () => {
        clock += 30_000;
      };
      try {
        await observer().reconcileOnce(NOW);
      } finally {
        spy.mockRestore();
      }
      expect(statusReads()).toEqual(stacks.map((s) => s.id));
    });

    it("queues no full pass while another one waits: a pass that runs long is followed by one pass, not one per tick", async () => {
      const stack = await seedStack({ status: "running", observedAt: at(-1) });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      onStatusRead = () => held;
      const o = observer();
      const running = o.reconcileOnce(NOW);
      await vi.waitFor(() => expect(statusReads()).toHaveLength(1));
      const ticks = [o.reconcileOnce(at(1)), o.reconcileOnce(at(2)), o.reconcileOnce(at(3))];
      onStatusRead = () => undefined;
      release();
      await Promise.all([running, ...ticks]);

      expect(statusReads()).toEqual([stack.id, stack.id]);
      // The pass that waited is the first one queued after the running one.
      expect((await health(stack.id)).map((c) => stampedAt(c.healthObservedAt, at(1)))).toEqual([true, true]);
    });

    it("reads the health of a plan that holds the mark of a platform feature, which the routes pass does not publish (issue #247)", async () => {
      // The read sends the executor the ids of the stack, never a plan: the health pass only needs the keys of the components.
      const stack = await seedStack({ status: "running", observedAt: at(-4), mark: "HP_TASK_RUN=srun_1" });
      expect(JSON.stringify(stack.plan)).toContain("HP_TASK_RUN=");

      await observer().reconcileOnce(NOW);

      expect(statusReads()).toEqual([stack.id]);
      const read = await health(stack.id);
      expect(read.map((c) => [c.componentKey, c.health])).toEqual([
        ["app", "healthy"],
        ["cache", "stopped"],
      ]);
      expect(read.map((c) => stampedAt(c.healthObservedAt, NOW))).toEqual([true, true]);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a failed read records every component unknown at the current time", async () => {
      const stack = await seedStack({ status: "running", observedAt: NOW });
      failing.add(stack.id);

      await observer().reconcileOnce(at(6));

      const rows = await health(stack.id);
      expect(rows.map((c) => [c.componentKey, c.health])).toEqual([
        ["app", "unknown"],
        ["cache", "unknown"],
      ]);
      expect(rows.map((c) => stampedAt(c.healthObservedAt, at(6)))).toEqual([true, true]);
      expect(
        appStackDisplayStatus({ stack: { status: "running", appliedRoutesHash: null }, plan: stack.plan, components: rows, domainCount: 0, now: at(6) }),
      ).toBe("unknown");
      expect(mutatingCalls()).toEqual([]);
    });

    describe("the settings of a container, as the last reading said them (#172)", () => {
      it("a reading stores for each container whether it has the settings of this release, and a container that is gone has none to be older", async () => {
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        expect(await bodies(stack.id)).toEqual([["app", null], ["cache", null]]);
        cache = "running";
        settings = { app: false, cache: true };
        await observer().reconcileOnce(NOW);
        expect(await bodies(stack.id)).toEqual([["app", false], ["cache", true]]);

        // The next reading says the container was replaced; the other is no longer there.
        cache = "missing";
        settings = { app: true };
        await observer().reconcileOnce(at(1));
        expect(await bodies(stack.id)).toEqual([["app", true], ["cache", null]]);
      });

      it("a reading that says nothing of it, and a read that failed, leave what was stored", async () => {
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        cache = "running";
        settings = { app: false, cache: false };
        await observer().reconcileOnce(NOW);
        expect(await bodies(stack.id)).toEqual([["app", false], ["cache", false]]);

        // An executor of an earlier release answers without the field.
        settings = {};
        await observer().reconcileOnce(at(1));
        expect(await bodies(stack.id)).toEqual([["app", false], ["cache", false]]);

        failing.add(stack.id);
        await observer().reconcileOnce(at(2));
        expect(await bodies(stack.id)).toEqual([["app", false], ["cache", false]]);
        expect((await health(stack.id)).map((c) => c.health)).toEqual(["unknown", "unknown"]);
      });
    });

    describe("a reading taken before a change is not written over it (#93)", () => {
      const rows = async (stackId: string) => (await health(stackId)).map((c) => [c.componentKey, c.health, c.healthObservedAt?.toISOString() ?? null]);
      const statusOf = async (stackId: string) => (await db().select({ status: appStacks.status }).from(appStacks).where(eq(appStacks.id, stackId)))[0]!.status;

      it("a stop that settles while the stack is being read keeps its stopped components", async () => {
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        onStatusRead = async () => {
          await db().update(appStacks).set({ status: "stopped" }).where(eq(appStacks.id, stack.id));
          await recordAppStackComponentHealthTransactional(db(), {
            organizationId: ORG,
            stackId: stack.id,
            observedAt: at(1),
            components: [
              { componentKey: "app", health: "stopped" },
              { componentKey: "cache", health: "stopped" },
            ],
          });
        };

        await observer().reconcileOnce(NOW);

        expect(statusReads()).toEqual([stack.id]);
        expect(await statusOf(stack.id)).toBe("stopped");
        expect(await rows(stack.id)).toEqual([
          ["app", "stopped", at(1).toISOString()],
          ["cache", "stopped", at(1).toISOString()],
        ]);
      });

      it("a stack that is not observed any more when the read comes back is not written, whatever the stamps are", async () => {
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        onStatusRead = async () => {
          await db().update(appStacks).set({ status: "stopped" }).where(eq(appStacks.id, stack.id));
        };

        await observer().reconcileOnce(NOW);

        expect(await rows(stack.id)).toEqual([
          ["app", "healthy", at(-1).toISOString()],
          ["cache", "healthy", at(-1).toISOString()],
        ]);
      });

      it("an operation queued while the stack is being read keeps the reading out", async () => {
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        onStatusRead = () => insertOperation(stack.id, "unknown", null, "stack.stop");

        await observer().reconcileOnce(NOW);

        expect(statusReads()).toEqual([stack.id]);
        expect(await rows(stack.id)).toEqual([
          ["app", "healthy", at(-1).toISOString()],
          ["cache", "healthy", at(-1).toISOString()],
        ]);
      });

      it("a component written after the read began, with a later time, is kept", async () => {
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        onStatusRead = () =>
          recordAppStackComponentHealthTransactional(db(), {
            organizationId: ORG,
            stackId: stack.id,
            observedAt: at(1),
            components: [
              { componentKey: "app", health: "unhealthy" },
              { componentKey: "cache", health: "unhealthy" },
            ],
          });

        await observer().reconcileOnce(NOW);

        expect(await rows(stack.id)).toEqual([
          ["app", "unhealthy", at(1).toISOString()],
          ["cache", "unhealthy", at(1).toISOString()],
        ]);
      });

      it("each reading is stamped with the time its own read began, not the time the pass began", async () => {
        const first = await seedStack({ status: "running", observedAt: at(-3) });
        const second = await seedStack({ status: "running", observedAt: at(-2) });
        let clock = Date.now();
        const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
        onStatusRead = () => {
          clock += 20_000;
        };
        try {
          await observer().reconcileOnce(NOW);
        } finally {
          spy.mockRestore();
        }

        expect(statusReads()).toEqual([first.id, second.id]);
        expect((await rows(first.id)).map((r) => r[2])).toEqual([NOW.toISOString(), NOW.toISOString()]);
        expect((await rows(second.id)).map((r) => r[2])).toEqual([new Date(NOW.getTime() + 20_000).toISOString(), new Date(NOW.getTime() + 20_000).toISOString()]);
      });
    });

    it("stacks whose reads keep failing do not starve the others: a healthy stack is read within two passes", async () => {
      for (let i = 0; i < 25; i += 1) failing.add((await seedStack({ status: "running", observedAt: null })).id);
      const healthy = await seedStack({ status: "running", observedAt: at(-1) });

      await observer().reconcileOnce(NOW);
      await observer().reconcileOnce(at(1));

      expect(statusReads()).toContain(healthy.id);
      const read = await health(healthy.id);
      expect(read.map((c) => [c.componentKey, c.health])).toEqual([
        ["app", "healthy"],
        ["cache", "stopped"],
      ]);
      expect(read.map((c) => stampedAt(c.healthObservedAt, at(1)))).toEqual([true, true]);
    });

    it("never selects a stack with no applied revision", async () => {
      const unapplied: Seeded[] = [];
      for (let i = 0; i < APP_STACK_OBSERVE_BATCH; i += 1) unapplied.push(await seedStack({ status: "failed", observedAt: null, applied: false }));
      const running = await seedStack({ status: "running", observedAt: at(-1) });

      await observer().reconcileOnce(NOW);

      expect(statusReads()).toEqual([running.id]);
      for (const stack of unapplied) expect((await health(stack.id)).map((c) => c.healthObservedAt)).toEqual([null, null]);
    });

    it("does nothing at all when the runtime is disabled", async () => {
      const stack = await seedStack({ status: "running", observedAt: null, domains: [{ hostname: "off.example.com", dnsNextCheckAt: at(-1) }] });

      await observer({ runtimeBackend: "disabled" }).reconcileOnce(NOW);

      expect(calls).toEqual([]);
      expect(lookups).toEqual([]);
      expect((await health(stack.id)).map((c) => c.healthObservedAt)).toEqual([null, null]);
      expect((await domainRow("off.example.com")).dnsStatus).toBe("unchecked");
      expect(await db().select().from(operations)).toEqual([]);
    });

    describe("a container that restarts between the passes is not a slow one (#367)", () => {
      /** One pass a minute on an application whose `cache` runs; what each says of `app` and whether the down alert is open. */
      async function minutes(
        stackId: string,
        obs: AppStackObserverService,
        passes: readonly { readonly restarts: number; readonly notRun: boolean }[],
        from = 0,
      ) {
        const seen: { health: string; alert: boolean }[] = [];
        for (const [i, pass] of passes.entries()) {
          appRestarts = pass.restarts;
          appNotRun = pass.notRun;
          await obs.reconcileOnce(at(from + i));
          // The recorder stamps the start of a trouble with the wall clock, as the pass's clock is the test's own: put it on that clock.
          await db().execute(
            sql`UPDATE app_stack_components SET unhealthy_since = LEAST(unhealthy_since, ${at(from + i).toISOString()}::timestamptz) WHERE stack_id = ${stackId} AND unhealthy_since IS NOT NULL`,
          );
          const app = (await health(stackId)).find((c) => c.componentKey === "app")!;
          const alerts = (await readAppStackAlerts(db(), at(from + i))).alerts.filter((a) => a.kind === "app_stack_down" && a.subject === stackId);
          seen.push({ health: app.health, alert: alerts.length > 0 });
        }
        return seen;
      }

      it("a component that restarts between every pass, whatever its check takes, is unhealthy from the second restart seen, and the down alert follows its window", async () => {
        cache = "running";
        const stack = await seedStack({ status: "running", observedAt: at(-1) });

        const seen = await minutes(stack.id, observer(), Array.from({ length: 12 }, (_, i) => ({ restarts: 3 * i, notRun: true })));

        // Nothing is compared with at the first pass, and one restart is not a loop: both are as slow as a first run.
        expect(seen.slice(0, 3).map((s) => s.health)).toEqual(["unknown", "unknown", "unhealthy"]);
        expect(seen.slice(2).every((s) => s.health === "unhealthy")).toBe(true);
        // Five minutes of trouble from minute 2, as for any other component, and no alert before.
        expect(seen.slice(0, 7).some((s) => s.alert)).toBe(false);
        expect(seen.slice(8).every((s) => s.alert)).toBe(true);
        expect(mutatingCalls()).toEqual([]);
      });

      it("a component that restarted once and then passes is never unhealthy and raises no alert", async () => {
        cache = "running";
        const stack = await seedStack({ status: "running", observedAt: at(-1) });

        const seen = await minutes(stack.id, observer(), [
          { restarts: 0, notRun: false },
          { restarts: 1, notRun: true },
          { restarts: 1, notRun: true },
          { restarts: 1, notRun: false },
          ...Array.from({ length: 8 }, () => ({ restarts: 1, notRun: false })),
        ]);

        expect(seen.slice(0, 4).map((s) => s.health)).toEqual(["healthy", "unknown", "unknown", "healthy"]);
        expect(seen.some((s) => s.health === "unhealthy" || s.alert)).toBe(false);
      });

      it("a restart of the executor alone, which starts every check again and leaves the count as it was, stays unknown and raises no alert", async () => {
        cache = "running";
        const stack = await seedStack({ status: "running", observedAt: at(-1) });

        const seen = await minutes(stack.id, observer(), Array.from({ length: 12 }, () => ({ restarts: 4, notRun: true })));

        expect(seen.every((s) => s.health === "unknown" && !s.alert)).toBe(true);
      });

      it("the first pass after a restart of the API compares with nothing: a count already high is not a loop until it grows at two passes", async () => {
        cache = "running";
        const stack = await seedStack({ status: "running", observedAt: at(-1) });
        await minutes(stack.id, observer(), [{ restarts: 0, notRun: false }]);

        const seen = await minutes(
          stack.id,
          observer(),
          [
            { restarts: 40, notRun: true },
            { restarts: 43, notRun: true },
            { restarts: 46, notRun: true },
          ],
          1,
        );

        expect(seen.map((s) => s.health)).toEqual(["unknown", "unknown", "unhealthy"]);
      });
    });
  });

  describe("writable layer pass (issue #47)", () => {
    const GIB = 1024 ** 3;
    const shown = async (stackId: string) => (await layers(stackId)).map((c) => [c.componentKey, c.bytes]);

    it("measures a stack that has a standard component, stores nothing for a strict one, and keeps the health pass as it was", async () => {
      const stack = await seedStack({ status: "running", standard: ["app"] });
      sizes.set(stack.id, [
        { componentKey: "app", writableBytes: 3 * GIB },
        // The Engine reports every container; a strict component's root filesystem is read-only, so what it says is not kept.
        { componentKey: "cache", writableBytes: 7 },
      ]);

      await observer().reconcileOnce(NOW);

      expect(sizeReads()).toEqual([stack.id]);
      expect(statusReads()).toEqual([stack.id]);
      const rows = await layers(stack.id);
      expect(rows.map((c) => [c.componentKey, c.bytes])).toEqual([["app", 3 * GIB], ["cache", null]]);
      expect(rows.map((c) => stampedAt(c.at, NOW))).toEqual([true, true]);
    });

    it("does not read the layers of a stack with no standard component, a version 1 plan included", async () => {
      const strict = await seedStack({ status: "running", standard: [] });
      const v1 = await seedStack({ status: "running" });
      sizes.set(strict.id, [{ componentKey: "app", writableBytes: 9 * GIB }]);

      await observer().reconcileOnce(NOW);

      expect(sizeReads()).toEqual([]);
      for (const stack of [strict, v1]) expect((await layers(stack.id)).map((c) => [c.bytes, c.at])).toEqual([[null, null], [null, null]]);
    });

    it("reads only a stack the health pass reads: running, degraded, failed or unknown, with no operation, applied and not deleted", async () => {
      const read = [
        await seedStack({ status: "running", standard: ["app"] }),
        await seedStack({ status: "degraded", standard: ["app"] }),
        await seedStack({ status: "failed", standard: ["app"] }),
      ];
      const skipped = [
        await seedStack({ status: "stopped", standard: ["app"] }),
        await seedStack({ status: "draft", standard: ["app"], applied: false }),
        await seedStack({ status: "updating", standard: ["app"] }),
        await seedStack({ status: "deleted", standard: ["app"] }),
      ];
      const locked = await seedStack({ status: "running", standard: ["app"] });
      await insertOperation(locked.id, "unknown", null);
      // Two passes: the third observable stack is reached by the second one.
      const o = observer();
      await o.reconcileOnce(NOW);
      await o.reconcileOnce(at(1));

      expect(sizeReads().sort()).toEqual(read.map((s) => s.id).sort());
      for (const stack of [...skipped, locked]) expect((await layers(stack.id)).map((c) => c.at)).toEqual([null, null]);
    });

    it(`reads at most ${String(APP_STACK_MEASURE_BATCH)} stacks per pass, never measured first, then the oldest, and a stack again only after ${String(APP_STACK_MEASURE_EVERY_MS / 60_000)} minutes`, async () => {
      expect(APP_STACK_MEASURE_BATCH).toBe(2);
      expect(APP_STACK_MEASURE_EVERY_MS).toBe(15 * 60_000);
      const middle = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-60), bytes: { app: GIB } } });
      const never = await seedStack({ status: "running", standard: ["app"], measured: { at: null } });
      const recent = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-5), bytes: { app: GIB } } });
      const oldest = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-120), bytes: { app: GIB } } });
      const o = observer();

      await o.reconcileOnce(NOW);
      expect(sizeReads()).toEqual([never.id, oldest.id]);

      calls = [];
      await o.reconcileOnce(at(1));
      expect(sizeReads()).toEqual([middle.id]);

      // The one that was fresh when the pass started is due after its quarter hour; the others are not, until theirs.
      calls = [];
      await o.reconcileOnce(at(11));
      expect(sizeReads()).toEqual([recent.id]);
      calls = [];
      await o.reconcileOnce(at(14));
      expect(sizeReads()).toEqual([]);
      // Three are due now, and the two that were measured first (the oldest measure) are read first.
      await o.reconcileOnce(at(17));
      expect(sizeReads()).toEqual([never.id, oldest.id]);
    });

    it("a size that is not reported, or a component the answer does not name, is stored as unknown, not kept as a size that still holds", async () => {
      const stack = await seedStack({
        status: "running",
        standard: ["app", "cache"],
        measured: { at: at(-60), bytes: { app: 9 * GIB, cache: 5 * GIB } },
      });
      sizes.set(stack.id, [{ componentKey: "app", writableBytes: null }]);

      await observer().reconcileOnce(NOW);

      expect(await shown(stack.id)).toEqual([["app", null], ["cache", null]]);
      expect((await layers(stack.id)).map((c) => stampedAt(c.at, NOW))).toEqual([true, true]);
    });

    it("a read that failed keeps the sizes known and only moves the time, so the stack goes to the back of the queue", async () => {
      const failing1 = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-60), bytes: { app: 5 * GIB } } });
      const other = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-50), bytes: { app: GIB } } });
      sizesFail.add(failing1.id);
      sizes.set(other.id, [{ componentKey: "app", writableBytes: 4 * GIB }]);

      await observer().reconcileOnce(NOW);

      expect(await shown(failing1.id)).toEqual([["app", 5 * GIB], ["cache", null]]);
      expect((await layers(failing1.id)).map((c) => stampedAt(c.at, NOW))).toEqual([true, true]);
      expect(await shown(other.id)).toEqual([["app", 4 * GIB], ["cache", null]]);
      // The rule that nothing is stopped for a size holds for a failed read too: it only moves a time.
      expect(sizeReads()).toEqual([failing1.id, other.id]);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a stack with a row its applied plan has no component for is measured once, then waits its turn like the others", async () => {
      // Rows follow the desired plan: after an upgrade that adds a component and fails, "app" has a row the applied plan
      // does not name, and nothing writes it. Two such stacks used to be always due and always first.
      const odd1 = await seedStack({ status: "running", only: "cache", standard: ["cache"] });
      const odd2 = await seedStack({ status: "running", only: "cache", standard: ["cache"] });
      const ordinary = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-60), bytes: { app: GIB } } });
      const o = observer();

      await o.reconcileOnce(NOW);
      expect(sizeReads()).toEqual([odd1.id, odd2.id]);

      calls = [];
      await o.reconcileOnce(at(1));
      expect(sizeReads()).toEqual([ordinary.id]);

      calls = [];
      await o.reconcileOnce(at(3));
      expect(sizeReads()).toEqual([]);
      // Their quarter hour is up: they are read again, as every other stack is.
      await o.reconcileOnce(at(17));
      expect(sizeReads()).toEqual([odd1.id, odd2.id]);
    });

    it("a stack that has no standard component any more has its sizes cleared on the next pass, and the alert closes", async () => {
      const limit = 8 * GIB;
      const big = { app: 9 * GIB, cache: 2 * GIB };
      // Rolled back to a version 1 plan, a profile changed to strict, and a component the applied plan no longer has.
      const v1 = await seedStack({ status: "running", measured: { at: at(-60), bytes: big } });
      const strict = await seedStack({ status: "running", standard: [], measured: { at: at(-60), bytes: big } });
      const gone = await seedStack({ status: "running", only: "cache", standard: ["cache"], measured: { at: at(-60), bytes: big } });
      sizes.set(gone.id, [{ componentKey: "cache", writableBytes: 3 * GIB }]);
      const open = async () => new Set((await listLargeAppStackWritableLayers(db(), { aboveBytes: limit })).map((row) => row.stackId));
      expect(await open()).toEqual(new Set([v1.id, strict.id, gone.id]));

      // A batch is two applications: the third is reached by the next pass.
      const o = observer();
      await o.reconcileOnce(NOW);
      await o.reconcileOnce(at(1));

      // Nothing to ask the Engine about for the first two; the third is asked, and only its standard component keeps a size.
      expect(sizeReads()).toEqual([gone.id]);
      expect(await shown(v1.id)).toEqual([["app", null], ["cache", null]]);
      expect(await shown(strict.id)).toEqual([["app", null], ["cache", null]]);
      expect(await shown(gone.id)).toEqual([["app", null], ["cache", 3 * GIB]]);
      expect(await open()).toEqual(new Set());
      expect(mutatingCalls()).toEqual([]);
    });

    it("a stack with no size kept and no standard component is not looked at again", async () => {
      const strict = await seedStack({ status: "running", standard: [], measured: { at: at(-60) } });
      const o = observer();
      await o.reconcileOnce(NOW);
      await o.reconcileOnce(at(20));
      expect(sizeReads()).toEqual([]);
      expect((await layers(strict.id)).map((c) => c.at?.toISOString())).toEqual([at(-60).toISOString(), at(-60).toISOString()]);
    });

    it.each([
      ["stopped", (id: string) => db().update(appStacks).set({ status: "stopped" }).where(eq(appStacks.id, id))],
      ["taken by an operation", (id: string) => insertOperation(id, "unknown", null)],
      ["deleted", (id: string) => db().update(appStacks).set({ status: "deleted", deletedAt: NOW }).where(eq(appStacks.id, id))],
    ] as const)("a stack %s while the read ran is not written", async (_case, change) => {
      const stack = await seedStack({ status: "running", standard: ["app"], measured: { at: at(-60), bytes: { app: GIB } } });
      sizes.set(stack.id, [{ componentKey: "app", writableBytes: 6 * GIB }]);
      onSizesRead = async () => {
        await change(stack.id);
      };

      await observer().reconcileOnce(NOW);

      expect(sizeReads()).toEqual([stack.id]);
      expect((await layers(stack.id)).map((c) => [c.componentKey, c.bytes, c.at?.toISOString()])).toEqual([
        ["app", GIB, at(-60).toISOString()],
        ["cache", null, at(-60).toISOString()],
      ]);
    });

    it("reads the layers last in the pass, so the DNS, the certificates and the routes never wait behind a slow read", async () => {
      const stack = await seedStack({ status: "running", standard: ["app"] });
      // The address lives on another stack: the route refresh this pass queues for it would make it unobservable until the next.
      await seedStack({ status: "stopped", domains: [{ hostname: "last.example.com", status: "active", dnsStatus: "ok" }] });
      sizes.set(stack.id, [{ componentKey: "app", writableBytes: GIB }]);
      const seen: { lookups: number; certificates: number }[] = [];
      onSizesRead = () => {
        seen.push({ lookups: lookups.length, certificates: calls.filter((c) => c.method === "getCertificateStatus").length });
      };

      await observer().reconcileOnce(NOW);

      expect(sizeReads()).toEqual([stack.id]);
      expect(seen).toEqual([{ lookups: lookups.length, certificates: 1 }]);
    });

    it("never starts, stops, restarts, recreates or deploys, whatever the size: a measure is a read", async () => {
      const huge = await seedStack({ status: "running", standard: ["app", "cache"] });
      sizes.set(huge.id, [
        { componentKey: "app", writableBytes: 100 * GIB },
        { componentKey: "cache", writableBytes: 9 * GIB },
      ]);
      const o = observer();
      await o.reconcileOnce(NOW);
      await o.reconcileOnce(at(20));
      await o.reconcileOnce(at(40));

      expect(sizeReads()).toEqual([huge.id, huge.id, huge.id]);
      // The port saw reads only: no method that is not a read of the Engine was called, and nothing was queued.
      expect(calls.map((c) => c.method).filter((m) => !/^get/.test(m))).toEqual([]);
      expect(mutatingCalls()).toEqual([]);
      expect(await deploys(huge.id)).toEqual([]);
      expect(await db().select().from(operations).where(eq(operations.resourceId, huge.id))).toEqual([]);
      expect((await db().select({ status: appStacks.status }).from(appStacks).where(eq(appStacks.id, huge.id)))[0]!.status).toBe("running");
    });

    it("only a full pass measures: a change of one stack's addresses does not", async () => {
      const stack = await seedStack({ status: "running", standard: ["app"] });
      await observer().reconcileStack(ORG, stack.id, NOW);
      expect(sizeReads()).toEqual([]);
    });

    it("starts no size read once the health reads have used the pass's 45 seconds", async () => {
      await seedStack({ status: "running", standard: ["app"], observedAt: at(-3) });
      let clock = Date.now();
      const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      onStatusRead = () => {
        clock += 50_000;
      };
      try {
        await observer().reconcileOnce(NOW);
      } finally {
        spy.mockRestore();
      }
      expect(statusReads()).toHaveLength(1);
      expect(sizeReads()).toEqual([]);
    });
  });

  describe("the archive of a deleted application (#357)", () => {
    /** A good backup of the application; `archive` is the job whose tar the executor holds for it. */
    async function backup(stackId: string, archive: { readonly job: string; readonly status: "preparing" | "ready" | "failed" } | null) {
      counter += 1;
      const id = `abk_obs_${String(counter)}`;
      await db()
        .insert(appStackBackups)
        .values({
          id,
          stackId,
          organizationId: ORG,
          kind: "manual",
          status: "succeeded",
          operationId: `op_obs_bk_${String(counter)}`,
          volumeKeys: ["data"],
          ...(archive === null
            ? {}
            : { archiveOperationId: archive.job, archiveStatus: archive.status, archiveReadyUntil: archive.status === "ready" ? at(30) : null }),
        });
      return id;
    }
    const markOf = async (backupId: string) =>
      (await db().select({ job: appStackBackups.archiveOperationId, status: appStackBackups.archiveStatus }).from(appStackBackups).where(eq(appStackBackups.id, backupId)))[0]!;

    it("the first pass releases the archive of an application deleted while no one released it", async () => {
      const gone = await seedStack({ status: "deleted" });
      const kept = await backup(gone.id, { job: "arc_gone", status: "ready" });

      await observer().reconcileOnce(NOW);

      expect(discarded).toEqual(["arc_gone"]);
      // The executor answered: the row stops naming a file that is no longer there, so the next start does not ask again.
      expect(await markOf(kept)).toEqual({ job: null, status: null });
    });

    it("asks once: the next pass, and the next start, find nothing to release", async () => {
      const gone = await seedStack({ status: "deleted" });
      await backup(gone.id, { job: "arc_once", status: "ready" });
      const first = observer();

      await first.reconcileOnce(NOW);
      await first.reconcileOnce(at(1));
      await observer().reconcileOnce(at(2));

      expect(discarded).toEqual(["arc_once"]);
    });

    it("a preparing or a failed archive is released too: the executor may hold its file", async () => {
      const gone = await seedStack({ status: "deleted" });
      await backup(gone.id, { job: "arc_prep", status: "preparing" });
      await backup(gone.id, { job: "arc_fail", status: "failed" });

      await observer().reconcileOnce(NOW);

      expect([...discarded].sort()).toEqual(["arc_fail", "arc_prep"]);
    });

    it("never touches a live application's archive, a deleted one's backup without one, or a backup of an application it does not know", async () => {
      const live = await seedStack({ status: "running" });
      await backup(live.id, { job: "arc_live", status: "ready" });
      const gone = await seedStack({ status: "deleted" });
      await backup(gone.id, null);
      await backup("stk_obs_unknown", { job: "arc_orphan", status: "ready" });

      await observer().reconcileOnce(NOW);

      expect(discarded).toEqual([]);
      expect(calls.filter((c) => c.method === "backups")).toEqual([]);
    });

    it("an executor that refuses does not stop the pass, and the mark stays for the next start", async () => {
      discardFails = true;
      const gone = await seedStack({ status: "deleted" });
      const kept = await backup(gone.id, { job: "arc_refused", status: "ready" });
      const live = await seedStack({ status: "running" });

      await expect(observer().reconcileOnce(NOW)).resolves.toBeUndefined();

      // The health pass ran after the refusal.
      expect(statusReads()).toContain(live.id);
      expect(await markOf(kept)).toEqual({ job: "arc_refused", status: "ready" });

      discardFails = false;
      await observer().reconcileOnce(at(1));
      expect(discarded).toEqual(["arc_refused"]);
      expect(await markOf(kept)).toEqual({ job: null, status: null });
    });

    it("a refusal on one application does not keep the others' archives", async () => {
      const first = await seedStack({ status: "deleted" });
      await backup(first.id, { job: "arc_a", status: "ready" });
      const second = await seedStack({ status: "deleted" });
      await backup(second.id, { job: "arc_b", status: "ready" });
      let asked = 0;
      const base = executor();
      const flaky = { ...base, backups: (req: { jobId: string }) => (asked++ === 0 ? Promise.reject(new Error("once")) : (base.backups as (r: unknown) => Promise<unknown>)(req)) };

      await new AppStackObserverService(
        client,
        flaky as unknown as DockerExecutorPort,
        dns,
        { runtimeBackend: "local-simulator", domainReconcileIntervalMs: null } as ControlPlaneRuntimeConfig,
        { triggerAsync } as unknown as OutboxWorkerService,
      ).reconcileOnce(NOW);

      expect(asked).toBe(2);
      expect(discarded).toHaveLength(1);
    });

    it("comes last in the pass: an executor slow to discard delays no observation", async () => {
      const gone = await seedStack({ status: "deleted" });
      await backup(gone.id, { job: "arc_last", status: "ready" });
      const live = await seedStack({ status: "running" });

      await observer().reconcileOnce(NOW);

      expect(statusReads()).toContain(live.id);
      const order = calls.map((c) => c.method);
      const first = order.indexOf("backups");
      expect(first).toBeGreaterThan(order.lastIndexOf("getAppStackStatus"));
      expect(order.slice(first).every((method) => method === "backups")).toBe(true);
      expect(discarded).toEqual(["arc_last"]);
    });

    it("starts no release once the pass's 45 seconds are used; the next pass asks", async () => {
      const gone = await seedStack({ status: "deleted" });
      await backup(gone.id, { job: "arc_late", status: "ready" });
      await seedStack({ status: "running" });
      const once = observer();
      let clock = Date.now();
      const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      onStatusRead = () => {
        clock += 50_000;
      };
      try {
        await once.reconcileOnce(NOW);
      } finally {
        spy.mockRestore();
        onStatusRead = () => undefined;
      }
      expect(discarded).toEqual([]);

      await once.reconcileOnce(at(1));
      expect(discarded).toEqual(["arc_late"]);
    });

    it("nothing is asked when the runtime is disabled", async () => {
      const gone = await seedStack({ status: "deleted" });
      await backup(gone.id, { job: "arc_off", status: "ready" });

      await observer({ runtimeBackend: "disabled" }).reconcileOnce(NOW);

      expect(discarded).toEqual([]);
    });
  });

  describe("links pass", () => {
    it("a database whose version cannot be linked moves behind the others, so a full batch of them never hides one that can", async () => {
      const application = await seedStack({ status: "running" });
      // The fixture plan has two components: nothing can be attached, the executor is not asked.
      const unusable: string[] = [];
      for (let i = 0; i < APP_STACK_LINK_RETRY_BATCH; i += 1) unusable.push((await seedStack({ status: "running" })).id);
      const linkable = await seedStack({ status: "running", only: "cache" });
      // The two-component databases waited longest, and fill the batch; one of them is also shown as connected elsewhere.
      const link = (i: number, consumerStackId: string, providerStackId: string, state: "pending" | "active") =>
        db()
          .insert(appStackLinks)
          .values({ id: `slnk_obs_${String(i)}`, organizationId: ORG, consumerStackId, providerStackId, state, updatedAt: at(-60 + i) });
      for (const [i, providerStackId] of [...unusable, linkable.id].entries()) await link(i, application.id, providerStackId, "pending");
      await link(99, (await seedStack({ status: "running" })).id, unusable[0]!, "active");
      const links = new AppStackLinksApplier(client, executor(), { runtimeBackend: "local-simulator" } as ControlPlaneRuntimeConfig);

      await links.retry();
      await links.retry();

      expect(calls.filter((c) => c.method === "syncAppStackLinks").map((c) => c.stackId)).toEqual([linkable.id]);
      const rows = await db().select().from(appStackLinks);
      expect(rows.filter((row) => row.providerStackId === linkable.id).map((row) => row.state)).toEqual(["active"]);
      // Their rows are touched, not changed: nothing was detached, so a connected link stays connected.
      const kept = rows.filter((row) => unusable.includes(row.providerStackId)).map((row) => [row.id, row.state]);
      expect(Object.fromEntries(kept)).toEqual({
        ...Object.fromEntries(unusable.map((_, i) => [`slnk_obs_${String(i)}`, "pending"])),
        slnk_obs_99: "active",
      });
    });

    it("an active link of a database whose version cannot be linked stays active when its links are applied", async () => {
      const application = await seedStack({ status: "running" });
      const database = await seedStack({ status: "running" });
      await db()
        .insert(appStackLinks)
        .values({ id: "slnk_obs_kept", organizationId: ORG, consumerStackId: application.id, providerStackId: database.id, state: "active", updatedAt: at(-60) });
      const links = new AppStackLinksApplier(client, executor(), { runtimeBackend: "local-simulator" } as ControlPlaneRuntimeConfig);

      await links.apply(database.id);

      expect(calls.filter((c) => c.method === "syncAppStackLinks")).toEqual([]);
      const [row] = await db().select().from(appStackLinks).where(eq(appStackLinks.id, "slnk_obs_kept"));
      expect(row!.state).toBe("active");
      // Touched: it goes behind the databases that waited longer.
      expect(row!.updatedAt.getTime()).toBeGreaterThan(at(-60).getTime());
    });
  });

  describe("links unsettle (#252)", () => {
    it("puts the active links of one database back to pending without asking the executor, and leaves every other row as it was", async () => {
      const database = await seedStack({ status: "running", only: "cache" });
      const other = await seedStack({ status: "running", only: "cache" });
      // A link is one application using one database, so each row has an application of its own.
      const row = async (id: string, providerStackId: string, state: "active" | "pending" | "removing") =>
        db()
          .insert(appStackLinks)
          .values({ id, organizationId: ORG, consumerStackId: (await seedStack({ status: "running" })).id, providerStackId, state, updatedAt: at(-60) });
      await row("slnk_uns_active", database.id, "active");
      await row("slnk_uns_pending", database.id, "pending");
      await row("slnk_uns_removing", database.id, "removing");
      await row("slnk_uns_other", other.id, "active");
      const links = new AppStackLinksApplier(client, executor(), { runtimeBackend: "local-simulator" } as ControlPlaneRuntimeConfig);

      await links.unsettle(database.id);

      expect(calls.filter((c) => c.method === "syncAppStackLinks")).toEqual([]);
      const states = Object.fromEntries((await db().select().from(appStackLinks)).map((r) => [r.id, r.state]));
      expect(states).toEqual({ slnk_uns_active: "pending", slnk_uns_pending: "pending", slnk_uns_removing: "removing", slnk_uns_other: "active" });
    });

    it("never throws: a database that refuses the write leaves the next action to read the links", async () => {
      const refusing = {
        db: {
          update: () => {
            throw new Error("the database refuses the write");
          },
        },
      } as unknown as typeof client;
      const links = new AppStackLinksApplier(refusing, executor(), { runtimeBackend: "local-simulator" } as ControlPlaneRuntimeConfig);

      await expect(links.unsettle("stk_any")).resolves.toBeUndefined();
    });
  });

  describe("DNS pass", () => {
    it("looks up due addresses only: ok resets the attempts, points_elsewhere backs off", async () => {
      const stack = await seedStack({
        status: "stopped",
        domains: [
          { hostname: "ok.example.com", dnsNextCheckAt: at(-1), dnsStatus: "not_found", dnsAttempts: 2 },
          { hostname: "later.example.com", dnsNextCheckAt: at(5) },
          { hostname: "away.example.com", dnsNextCheckAt: at(-1), dnsAttempts: 1 },
        ],
      });
      answers.set("away.example.com", { a: ["203.0.113.9"], aaaa: [] });

      await observer().reconcileOnce(NOW);

      expect(lookups).toEqual(["away.example.com", "ok.example.com"]);
      expect(await domainRow("ok.example.com")).toMatchObject({
        dnsStatus: "ok",
        dnsAttempts: 0,
        dnsCheckedAt: NOW,
        dnsNextCheckAt: nextDnsCheckAt(NOW, "ok", 2),
        dnsObserved: { a: [IPV4], aaaa: [] },
      });
      expect(await domainRow("away.example.com")).toMatchObject({
        dnsStatus: "points_elsewhere",
        dnsAttempts: 2,
        dnsNextCheckAt: nextDnsCheckAt(NOW, "points_elsewhere", 1),
      });
      expect(await domainRow("later.example.com")).toMatchObject({ dnsStatus: "unchecked", dnsCheckedAt: null });

      lookups = [];
      const later = await domainRow("later.example.com");
      await observer().reconcileStack(ORG, stack.id, NOW, { forceDnsIds: [later.id] });
      expect(lookups).toEqual(["later.example.com"]);
    });
  });

  describe("certificate pass", () => {
    it("requests a certificate only for an active address with DNS ok while ACME is on", async () => {
      await seedStack({
        status: "stopped",
        domains: [
          { hostname: "go.example.com", status: "active", dnsStatus: "ok" },
          { hostname: "pending.example.com", dnsStatus: "ok" },
          { hostname: "nodns.example.com", status: "active", dnsStatus: "not_found" },
        ],
      });

      await observer().reconcileOnce(NOW);

      const go = await domainRow("go.example.com");
      expect(go).toMatchObject({ certStatus: "requested", certRequestedAt: NOW });
      expect((await domainRow("pending.example.com")).certStatus).toBe("none");
      expect((await domainRow("nodns.example.com")).certStatus).toBe("none");
      expect(await audits(go.id)).toMatchObject([
        {
          action: "site.certificate.requested",
          actorType: "system",
          actorId: null,
          organizationId: ORG,
          targetType: "app_stack_domain",
          targetId: go.id,
          details: { hostname: "go.example.com", challenge: "http-01" },
        },
      ]);

      await seedStack({ status: "stopped", domains: [{ hostname: "noacme.example.com", status: "active", dnsStatus: "ok" }] });
      report = { ...report, acmeEnabled: false };
      await observer().reconcileOnce(NOW);
      expect((await domainRow("noacme.example.com")).certStatus).toBe("none");
    });

    it("a requested address becomes active when the report holds its certificate", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "tls.example.com", status: "active", dnsStatus: "ok", certStatus: "requested", certRequestedAt: at(-2) }],
      });
      report = { ...report, certificates: [{ hostname: "tls.example.com", notAfter: "2027-02-20T00:00:00.000Z", serialNumber: "0a" }] };

      await observer().reconcileOnce(NOW);

      const row = await domainRow("tls.example.com");
      expect(row).toMatchObject({ certStatus: "active", certExpiresAt: new Date("2027-02-20T00:00:00.000Z"), certAttempts: 0, certProblem: null });
      expect(await audits(row.id, "site.certificate.issued")).toMatchObject([
        { targetType: "app_stack_domain", targetId: row.id, details: { hostname: "tls.example.com", serialNumber: "0a" } },
      ]);
    });

    it("a reported failure fails the address and writes a redacted site.certificate.failed row", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "bad.example.com", status: "active", dnsStatus: "ok", certStatus: "requested", certRequestedAt: at(-2) }],
      });
      report = {
        ...report,
        failures: [{ hostname: "bad.example.com", at: at(-1).toISOString(), kind: "obtain", problem: "not_pointing", detail: "refused Bearer abc.def-123" }],
      };

      await observer().reconcileOnce(NOW);

      const row = await domainRow("bad.example.com");
      expect(row).toMatchObject({ certStatus: "failed", certProblem: "not_pointing", certAttempts: 1, certRetryAt: certRetryAt(NOW, "not_pointing", 0) });
      const [failed] = await audits(row.id, "site.certificate.failed");
      expect(failed).toMatchObject({
        actorType: "system",
        organizationId: ORG,
        targetType: "app_stack_domain",
        targetId: row.id,
        details: { hostname: "bad.example.com", problem: "not_pointing", challenge: "http-01" },
      });
      expect(JSON.stringify(failed!.details)).not.toContain("abc.def-123");
    });

    it("an unreadable report moves nothing", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "store.example.com", status: "active", dnsStatus: "ok", certStatus: "requested", certRequestedAt: at(-30) }],
      });
      report = {
        ...report,
        readable: false,
        certificates: [{ hostname: "store.example.com", notAfter: "2027-02-20T00:00:00.000Z", serialNumber: "0b" }],
      };

      await observer().reconcileOnce(NOW);

      const row = await domainRow("store.example.com");
      expect(row).toMatchObject({ certStatus: "requested", certRequestedAt: at(-30), certExpiresAt: null });
      expect(await audits(row.id)).toEqual([]);
    });
  });

  // #298: a clock that ran ahead and was set right leaves stored times in the future. They must not hold the loop back.
  describe("times stamped one hour ahead of the clock", () => {
    const requestedAhead = (hostname: string, over: Partial<typeof appStackDomains.$inferInsert> = {}) =>
      seedStack({
        status: "stopped",
        domains: [{ hostname, status: "active", dnsStatus: "ok", certStatus: "requested", certRequestedAt: at(60), ...over }],
      });
    const failureAt = (hostname: string, when: Date): CertificateStatusReport["failures"] => [
      { hostname, at: when.toISOString(), kind: "obtain", problem: "not_pointing", detail: "refused" },
    ];

    it("the next pass looks the name up", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "ahead.example.com", dnsStatus: "not_found", dnsAttempts: 3, dnsCheckedAt: at(60), dnsNextCheckAt: at(60 + 360) }],
      });

      await observer().reconcileOnce(NOW);

      expect(lookups).toEqual(["ahead.example.com"]);
      expect(await domainRow("ahead.example.com")).toMatchObject({
        dnsStatus: "ok",
        dnsAttempts: 0,
        dnsCheckedAt: NOW,
        dnsNextCheckAt: nextDnsCheckAt(NOW, "ok", 3),
      });
    });

    it("a name checked at a normal time and due later is left alone", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "normal.example.com", dnsStatus: "not_found", dnsAttempts: 3, dnsCheckedAt: at(-1), dnsNextCheckAt: at(5) }],
      });

      await observer().reconcileOnce(NOW);

      expect(lookups).toEqual([]);
      expect(await domainRow("normal.example.com")).toMatchObject({ dnsStatus: "not_found", dnsAttempts: 3, dnsCheckedAt: at(-1) });
    });

    it("an order with a reported failure becomes failed", async () => {
      await requestedAhead("bad.example.com");
      report = { ...report, failures: failureAt("bad.example.com", NOW) };

      await observer().reconcileOnce(NOW);

      expect(await domainRow("bad.example.com")).toMatchObject({
        certStatus: "failed",
        certProblem: "not_pointing",
        certAttempts: 1,
        certRetryAt: certRetryAt(NOW, "not_pointing", 0),
      });
      // The proxy is asked for failures since a time that has come, not since one hour ahead.
      expect(askedSince.map((s) => Date.parse(s) <= NOW.getTime())).toEqual([true]);
    });

    it("an order with no failure is closed after 10 minutes of real time", async () => {
      await requestedAhead("open.example.com");

      await observer().reconcileOnce(NOW);
      expect(await domainRow("open.example.com")).toMatchObject({ certStatus: "requested", certRequestedAt: NOW });
      await observer().reconcileOnce(at(9));
      expect((await domainRow("open.example.com")).certStatus).toBe("requested");
      await observer().reconcileOnce(at(10));

      expect(await domainRow("open.example.com")).toMatchObject({ certStatus: "failed", certProblem: "other", certRetryAt: at(25) });
    });

    it("a name in none with DNS ready is not ordered at once: its order time becomes now and the 15 minutes run from it", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "go.example.com", status: "active", dnsStatus: "ok", certStatus: "none", certRequestedAt: at(60) }],
      });

      await observer().reconcileOnce(NOW);
      expect(await domainRow("go.example.com")).toMatchObject({ certStatus: "none", certRequestedAt: NOW });
      await observer().reconcileOnce(at(14));
      expect((await domainRow("go.example.com")).certStatus).toBe("none");
      await observer().reconcileOnce(at(15));

      expect(await domainRow("go.example.com")).toMatchObject({ certStatus: "requested", certRequestedAt: at(15) });
    });

    it("a failed name that is due is not ordered at once either, and is ordered 15 minutes later", async () => {
      await seedStack({
        status: "stopped",
        domains: [
          { hostname: "fail.example.com", status: "active", dnsStatus: "ok", certStatus: "failed", certProblem: "other", certAttempts: 1, certRetryAt: at(-1), certRequestedAt: at(60) },
        ],
      });

      await observer().reconcileOnce(NOW);
      expect(await domainRow("fail.example.com")).toMatchObject({ certStatus: "failed", certRequestedAt: NOW });
      await observer().reconcileOnce(at(14));
      expect((await domainRow("fail.example.com")).certStatus).toBe("failed");
      await observer().reconcileOnce(at(15));

      expect(await domainRow("fail.example.com")).toMatchObject({ certStatus: "requested", certRequestedAt: at(15) });
    });

    it("a failed name stamped ahead whose retry time is due gets its retry time 15 minutes from now", async () => {
      await seedStack({
        status: "stopped",
        domains: [
          { hostname: "due.example.com", status: "active", dnsStatus: "ok", certStatus: "failed", certProblem: "other", certAttempts: 1, certRetryAt: at(-1), certRequestedAt: at(60) },
        ],
      });

      await observer().reconcileOnce(NOW);

      expect(await domainRow("due.example.com")).toMatchObject({ certStatus: "failed", certRequestedAt: NOW, certRetryAt: at(15), certAttempts: 1 });
    });

    it("a failed name stamped ahead keeps a retry time later than 15 minutes from now", async () => {
      await seedStack({
        status: "stopped",
        domains: [
          { hostname: "late.example.com", status: "active", dnsStatus: "ok", certStatus: "failed", certProblem: "other", certAttempts: 2, certRetryAt: at(3 * 60), certRequestedAt: at(60) },
        ],
      });

      await observer().reconcileOnce(NOW);

      expect(await domainRow("late.example.com")).toMatchObject({ certStatus: "failed", certRequestedAt: NOW, certRetryAt: at(3 * 60) });
    });

    it("a name in another state stamped ahead keeps its retry time", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "none.example.com", status: "active", dnsStatus: "ok", certStatus: "none", certRetryAt: at(-1), certRequestedAt: at(60) }],
      });

      await observer().reconcileOnce(NOW);

      expect(await domainRow("none.example.com")).toMatchObject({ certStatus: "none", certRequestedAt: NOW, certRetryAt: at(-1) });
    });

    it("a name whose last order is at a normal time keeps the 15 minutes between two orders", async () => {
      await seedStack({
        status: "stopped",
        domains: [{ hostname: "gap.example.com", status: "active", dnsStatus: "ok", certStatus: "none", certRequestedAt: at(-5) }],
      });

      await observer().reconcileOnce(NOW);
      expect((await domainRow("gap.example.com")).certStatus).toBe("none");
      await observer().reconcileOnce(at(10));

      expect(await domainRow("gap.example.com")).toMatchObject({ certStatus: "requested", certRequestedAt: at(10) });
    });

    it("a failure replaces a retry time stamped beyond the longest backoff", async () => {
      await requestedAhead("far.example.com", { certRequestedAt: at(-2), certRetryAt: at(3 * 24 * 60) });
      report = { ...report, failures: failureAt("far.example.com", at(-1)) };

      await observer().reconcileOnce(NOW);

      expect(await domainRow("far.example.com")).toMatchObject({ certStatus: "failed", certRetryAt: at(15) });
    });

    it("a failure keeps a retry time within the longest backoff, as before", async () => {
      await requestedAhead("near.example.com", { certRequestedAt: at(-2), certRetryAt: at(23 * 60) });
      report = { ...report, failures: failureAt("near.example.com", at(-1)) };

      await observer().reconcileOnce(NOW);

      expect(await domainRow("near.example.com")).toMatchObject({ certStatus: "failed", certRetryAt: at(23 * 60) });
    });
  });

  describe("route refresh", () => {
    beforeEach(() => {
      cache = "running";
    });

    it("a new address on a running stack queues exactly one system deploy of the applied revision, and the next pass none", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "new.example.com" }] });

      await observer().reconcileOnce(NOW);

      const [op, ...more] = await deploys(stack.id);
      expect(more).toEqual([]);
      expect(op).toMatchObject({ requestedByUserId: null, resourceType: "stack", lockKey: `stack:${stack.id}` });
      expect(op!.idempotencyKey).toMatch(/^sys_routes_[0-9a-f]{32}$/);
      const [deployment] = await db().select().from(appStackDeployments).where(eq(appStackDeployments.operationId, op!.id));
      expect(deployment!.revisionId).toBe(stack.revisionId);
      expect(await db().select({ id: appStackRevisions.id }).from(appStackRevisions).where(eq(appStackRevisions.stackId, stack.id))).toHaveLength(1);
      const [row] = await db().select().from(appStacks).where(eq(appStacks.id, stack.id));
      expect(row).toMatchObject({ status: "updating", appliedRevisionId: stack.revisionId, desiredRevisionId: stack.revisionId });
      expect(await audits(stack.id, "app.stack.deploy")).toMatchObject([
        {
          actorType: "system",
          actorId: null,
          organizationId: ORG,
          targetType: "app_stack",
          targetId: stack.id,
          details: {
            operationId: op!.id,
            deploymentId: deployment!.id,
            revisionId: stack.revisionId,
            templateVersionId: "atv_obs1",
            status: "updating",
            trigger: "routes",
          },
        },
      ]);
      expect(triggerAsync).toHaveBeenCalledTimes(1);
      expect(mutatingCalls()).toEqual([]);

      await observer().reconcileOnce(NOW);
      expect(await deploys(stack.id)).toHaveLength(1);
      expect(triggerAsync).toHaveBeenCalledTimes(1);
    });

    it("publishes no address of a plan that holds the mark of a platform feature: no deploy is queued (issue #247)", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "marked.example.com" }], mark: "HP_TERMINAL_SESSION=term_1" });

      await observer().reconcileOnce(NOW);

      // The health pass reads it (the stack is observed); the routes pass sends the proxy a plan, so it needs the whole rule.
      expect(statusReads()).toEqual([stack.id]);
      expect(await deploys(stack.id)).toEqual([]);
      expect(await db().select().from(operations)).toEqual([]);
      expect(triggerAsync).not.toHaveBeenCalled();
      expect(mutatingCalls()).toEqual([]);
    });

    /** The fingerprint a successful publication of these routes leaves with the routes hash (issue #113: unknown means refresh). */
    const fingerprintOf = async (stackId: string, appliedRoutesHash: string | null) =>
      appStackAddressesHash(await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId)), appliedRoutesHash);

    it("queues nothing while the published routes match the addresses", async () => {
      const stack = await seedStack({ status: "degraded", domains: [{ hostname: "same.example.com" }] });
      const rows = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
      const { entries } = appStackRoutePlan({ plan: stack.plan, domains: rows, include: new Set(["app"]), now: NOW, acmeEnabled: true });
      const appliedRoutesHash = appStackRoutesHash(entries);
      await db().update(appStacks).set({ appliedRoutesHash, appliedAddressesHash: await fingerprintOf(stack.id, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));

      await observer().reconcileOnce(NOW);

      expect(await db().select().from(operations)).toEqual([]);
      expect(triggerAsync).not.toHaveBeenCalled();
    });

    it("an address being removed gets the refresh that frees its name, even when the routes it would publish are the stored ones; a failed one is retried after 10 minutes (issue #112)", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "stays.example.com" }, { hostname: "leaves.example.com" }] });
      const rows = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
      const live = rows.filter((r) => r.hostname === "stays.example.com");
      const { entries } = appStackRoutePlan({ plan: stack.plan, domains: live, include: new Set(["app"]), now: NOW, acmeEnabled: true });
      // What the failed refresh was queued with: the addresses that stay.
      const appliedRoutesHash = appStackRoutesHash(entries);
      await db().update(appStacks).set({ appliedRoutesHash, appliedAddressesHash: appStackAddressesHash(live, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));
      await db().update(appStackDomains).set({ removalRequestedAt: at(-20) }).where(eq(appStackDomains.hostname, "leaves.example.com"));
      await insertOperation(stack.id, "failed", at(-5));

      await observer().reconcileOnce(NOW);
      expect(await deploys(stack.id)).toEqual([]);

      await observer().reconcileOnce(at(6));
      expect(await deploys(stack.id)).toHaveLength(1);
    });

    it("withdraws the last removed address without a certificate report; stacks with addresses wait for one", async () => {
      reportFails = true;
      const removed = await seedStack({ status: "running", routesHash: "f".repeat(64) });
      const waiting = await seedStack({ status: "running", domains: [{ hostname: "wait.example.com" }] });

      await observer().reconcileOnce(NOW);

      expect(await deploys(removed.id)).toHaveLength(1);
      expect(await deploys(waiting.id)).toEqual([]);
    });

    it("queues none for stopped or failed stacks", async () => {
      await seedStack({ status: "stopped", domains: [{ hostname: "stopped.example.com" }] });
      await seedStack({ status: "failed", domains: [{ hostname: "failed.example.com" }] });

      await observer().reconcileOnce(NOW);

      expect(await db().select().from(operations)).toEqual([]);
      expect(triggerAsync).not.toHaveBeenCalled();
    });

    it("a running stack whose newer version was not installed gets the routes of the revision that runs, and the refresh names that revision", async () => {
      // An upgrade that failed before it changed anything: the desired revision stays the new one, the applied one runs.
      const stack = await seedStack({ status: "running", desiredDiffers: true, domains: [{ hostname: "upgrade.example.com" }] });
      await insertOperation(stack.id, "failed", at(-30));

      await observer().reconcileOnce(NOW);

      const [op, ...more] = await deploys(stack.id);
      expect(more).toEqual([]);
      expect(op!.idempotencyKey).toMatch(/^sys_routes_[0-9a-f]{32}$/);
      const [deployment] = await db().select().from(appStackDeployments).where(eq(appStackDeployments.operationId, op!.id));
      expect(deployment!.revisionId).toBe(stack.revisionId);
      const [outbox] = await db().select().from(outboxEvents).where(eq(outboxEvents.aggregateId, stack.id));
      expect(outbox!.payload).toMatchObject({ revisionId: stack.revisionId });
      const [row] = await db().select().from(appStacks).where(eq(appStacks.id, stack.id));
      expect(row).toMatchObject({ appliedRevisionId: stack.revisionId, desiredRevisionId: `${stack.revisionId}_b` });
      expect(await audits(stack.id, "app.stack.deploy")).toMatchObject([{ details: { revisionId: stack.revisionId, trigger: "routes" } }]);
      expect(mutatingCalls()).toEqual([]);
    });

    it("backs off for 10 minutes after a failed operation", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "retry.example.com" }] });
      // The last publication had no healthy target: it recorded its addresses and no routes (issue #113: with neither
      // recorded, the first pass would not wait).
      await db().update(appStacks).set({ appliedAddressesHash: await fingerprintOf(stack.id, null) }).where(eq(appStacks.id, stack.id));
      await insertOperation(stack.id, "failed", at(-5));

      await observer().reconcileOnce(NOW);
      expect(await deploys(stack.id)).toEqual([]);

      await observer().reconcileOnce(at(6));
      expect(await deploys(stack.id)).toHaveLength(1);
    });

    it("a change of the routing options does not wait out those 10 minutes; a pass of the loop still does", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "options.example.com" }] });
      await db().update(appStacks).set({ appliedAddressesHash: await fingerprintOf(stack.id, null) }).where(eq(appStacks.id, stack.id));
      await insertOperation(stack.id, "failed", at(-5));
      const obs = observer();

      await obs.reconcileStack(ORG, stack.id, NOW);
      await obs.reconcileOnce(NOW);
      expect(await deploys(stack.id)).toEqual([]);

      await obs.reconcileStack(ORG, stack.id, NOW, { optionsChanged: true });
      expect(await deploys(stack.id)).toHaveLength(1);
    });

    it("never undoes a stop: a stop that failed after unpublish or that recovery settled as degraded gets no deploy on any later pass", async () => {
      const failedStop = await seedStack({ status: "degraded", domains: [{ hostname: "failed-stop.example.com" }] });
      await insertOperation(failedStop.id, "failed", at(-5), "stack.stop");
      const recoveredStop = await seedStack({ status: "degraded", domains: [{ hostname: "recovered-stop.example.com" }] });
      await insertOperation(recoveredStop.id, "succeeded", at(-5), "stack.stop");

      for (const now of [NOW, at(11), at(120)]) await observer().reconcileOnce(now);

      expect(await db().select().from(operations).where(eq(operations.kind, "stack.deploy"))).toEqual([]);
      expect(triggerAsync).not.toHaveBeenCalled();
    });

    const routesOf = async (stackId: string, hostnames: readonly string[]) => {
      const [stack] = await db().select().from(appStacks).where(eq(appStacks.id, stackId));
      const plan = (await db().select().from(appStackRevisions).where(eq(appStackRevisions.id, stack!.appliedRevisionId!)))[0]!.plan as ApprovedStackPlan;
      const rows = (await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId))).filter((r) => hostnames.includes(r.hostname));
      const { entries } = appStackRoutePlan({ plan, domains: rows, include: new Set(["app"]), now: NOW, acmeEnabled: true });
      return entries.length > 0 ? appStackRoutesHash(entries) : null;
    };
    /** What the routes-only deploy leaves behind once it published `hostnames`. */
    const settleRefresh = async (stackId: string, hostnames: readonly string[]) => {
      const appliedRoutesHash = await routesOf(stackId, hostnames);
      await db().update(operations).set({ status: "succeeded", completedAt: NOW }).where(eq(operations.resourceId, stackId));
      await db().update(appStacks).set({ status: "running", appliedRoutesHash }).where(eq(appStacks.id, stackId));
    };
    const allDeploys = (stackId: string) =>
      db().select().from(operations).where(and(eq(operations.resourceId, stackId), eq(operations.kind, "stack.deploy")));

    it("a stopped or missing accessory holds nothing: a removed address is withdrawn on the next pass, with reads only", async () => {
      for (const state of ["stopped", "missing"] as const) {
        cache = state;
        const stack = await seedStack({ status: "running", domains: [{ hostname: `keep-${state}.example.com` }, { hostname: `gone-${state}.example.com` }] });
        await db().update(appStacks).set({ appliedRoutesHash: await routesOf(stack.id, [`keep-${state}.example.com`, `gone-${state}.example.com`]) }).where(eq(appStacks.id, stack.id));
        await db().delete(appStackDomains).where(eq(appStackDomains.hostname, `gone-${state}.example.com`));

        await observer().reconcileOnce(NOW);

        expect(await deploys(stack.id)).toHaveLength(1);
        expect((await health(stack.id)).find((h) => h.componentKey === "cache")!.health).toBe(state);
      }
      expect(mutatingCalls()).toEqual([]);
    });

    // The platform queues a prune every night and a customer a download: neither touches the containers or the routes, so a
    // finished one is not the last action on the application. After a stop that failed it would hide the stop, and the routes
    // of an application the customer asked to stop would be published again.
    it.each(["stack.prune", "stack.download"] as const)(
      "a finished %s does not hide a stop that did not finish: the routes of that application stay withdrawn",
      async (kind) => {
        const seed = async (name: string) => {
          const hostnames = [`keep-${name}.example.com`, `gone-${name}.example.com`];
          const stack = await seedStack({ status: "running", domains: hostnames.map((hostname) => ({ hostname })) });
          await db().update(appStacks).set({ appliedRoutesHash: await routesOf(stack.id, hostnames) }).where(eq(appStacks.id, stack.id));
          await db().delete(appStackDomains).where(eq(appStackDomains.hostname, hostnames[1]!));
          return stack;
        };
        const stopped = await seed("stopped");
        await insertOperation(stopped.id, "failed", at(-20), "stack.stop", at(-20));
        await insertOperation(stopped.id, "succeeded", at(-10), kind, at(-10));
        // The same read with no stop before it: the finished one is no action, so the removed address is withdrawn.
        const alone = await seed("alone");
        await insertOperation(alone.id, "succeeded", at(-10), kind, at(-10));

        await observer().reconcileOnce(NOW);

        expect(await deploys(stopped.id)).toEqual([]);
        expect(await deploys(alone.id)).toHaveLength(1);
      },
    );

    it.each(["stack.prune", "stack.download"] as const)("a %s still open stays an action in progress: no refresh is queued behind it", async (kind) => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: `open-${kind}.example.com` }, { hostname: `open-gone-${kind}.example.com` }] });
      await db().update(appStacks).set({ appliedRoutesHash: await routesOf(stack.id, [`open-${kind}.example.com`, `open-gone-${kind}.example.com`]) }).where(eq(appStacks.id, stack.id));
      await db().delete(appStackDomains).where(eq(appStackDomains.hostname, `open-gone-${kind}.example.com`));
      await insertOperation(stack.id, "unknown", null, kind, at(-10));

      await observer().reconcileOnce(NOW);

      expect(await deploys(stack.id)).toEqual([]);
    });

    it("an address added while its target reads unhealthy queues nothing; the pass after it reads healthy queues the refresh", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "later.example.com" }] });

      appHealth = "unhealthy";
      await observer().reconcileOnce(NOW);
      expect(await deploys(stack.id)).toEqual([]);

      appHealth = "healthy";
      await observer().reconcileOnce(at(1));
      expect(await deploys(stack.id)).toHaveLength(1);
      expect(mutatingCalls()).toEqual([]);
    });

    // Issue #377: a check that has not finished its first run (after an executor restart) is stored `unknown`, which is no evidence
    // of a change: the route that was published stays, instead of being withdrawn for the minutes the check takes to pass.
    it("a published target whose check has not finished its first run keeps its route; a target that fails is still withdrawn (issue #377)", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "first-run.example.com" }] });
      const appliedRoutesHash = await routesOf(stack.id, ["first-run.example.com"]);
      await db().update(appStacks).set({ appliedRoutesHash, appliedAddressesHash: await fingerprintOf(stack.id, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));
      const app = async () => (await health(stack.id)).find((h) => h.componentKey === "app")!.health;

      appNotRun = true;
      for (const minute of [0, 1, 6, 30]) {
        await observer().reconcileOnce(at(minute));
        expect(await app()).toBe("unknown");
      }
      expect(await allDeploys(stack.id)).toEqual([]);
      expect(triggerAsync).not.toHaveBeenCalled();

      // The same stack with a check that ran and failed: the target is withdrawn as before.
      appNotRun = false;
      appHealth = "unhealthy";
      await observer().reconcileOnce(at(31));
      expect(await app()).toBe("unhealthy");
      expect(await allDeploys(stack.id)).toHaveLength(1);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a target that reads unknown holds back a change of health only: an address added or removed meanwhile is refreshed at once (issue #377)", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "kept.example.com" }, { hostname: "gone.example.com" }] });
      const appliedRoutesHash = await routesOf(stack.id, ["kept.example.com", "gone.example.com"]);
      const rows = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
      await db().update(appStacks).set({ appliedRoutesHash, appliedAddressesHash: appStackAddressesHash(rows, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));
      appNotRun = true;
      await observer().reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toEqual([]);

      await db().delete(appStackDomains).where(eq(appStackDomains.hostname, "gone.example.com"));
      await observer().reconcileOnce(at(1));
      expect(await allDeploys(stack.id)).toHaveLength(1);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a flapping target queues at most one refresh per five minutes; a removed or added address is never delayed", async () => {
      const obs = observer();
      const stack = await seedStack({ status: "running", domains: [{ hostname: "a.example.com" }, { hostname: "b.example.com" }] });
      await db().update(appStacks).set({ appliedRoutesHash: await routesOf(stack.id, ["a.example.com"]) }).where(eq(appStacks.id, stack.id));

      await obs.reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toHaveLength(1);
      await settleRefresh(stack.id, ["a.example.com", "b.example.com"]);
      for (const minute of [1, 2, 3, 4]) {
        appHealth = minute % 2 === 1 ? "unhealthy" : "healthy";
        await obs.reconcileOnce(at(minute));
      }
      expect(await allDeploys(stack.id)).toHaveLength(1);

      await db().delete(appStackDomains).where(eq(appStackDomains.hostname, "b.example.com"));
      await obs.reconcileOnce(at(4.5));
      expect(await allDeploys(stack.id)).toHaveLength(2);
      await settleRefresh(stack.id, ["a.example.com"]);
      await db()
        .insert(appStackDomains)
        .values({ id: `sdom_obs_c_${stack.id}`, stackId: stack.id, organizationId: ORG, componentKey: "app", internalPort: 8080, hostname: "c.example.com", dnsNextCheckAt: at(60) });
      await obs.reconcileOnce(at(5));
      expect(await allDeploys(stack.id)).toHaveLength(3);
      await settleRefresh(stack.id, ["a.example.com", "c.example.com"]);

      appHealth = "unhealthy";
      await obs.reconcileOnce(at(5 + APP_STACK_ROUTE_REFRESH_INTERVAL_MS / 60_000 - 0.5));
      expect(await allDeploys(stack.id)).toHaveLength(3);
      await obs.reconcileOnce(at(5 + APP_STACK_ROUTE_REFRESH_INTERVAL_MS / 60_000));
      expect(await allDeploys(stack.id)).toHaveLength(4);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a change of the options never waits the five minutes: a path to the other entry point a minute after compression is refreshed at once", async () => {
      const obs = observer();
      const stack = await seedStack({
        status: "running",
        ingress: [
          { componentKey: "app", port: 8080 },
          { componentKey: "cache", port: 6379 },
        ],
        domains: [{ hostname: "two.example.com" }],
      });
      /** The routes of today's rows with both entry points healthy, as a refresh publishes them. */
      const published = async () => {
        const rows = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
        const plan = { ingress: [{ componentKey: "app", port: 8080 }, { componentKey: "cache", port: 6379 }] };
        return appStackRoutesHash(appStackRoutePlan({ plan, domains: rows, include: new Set(["app", "cache"]), now: NOW, acmeEnabled: true }).entries);
      };
      const settle = async () => {
        await db().update(operations).set({ status: "succeeded", completedAt: NOW }).where(eq(operations.resourceId, stack.id));
        await db().update(appStacks).set({ status: "running", appliedRoutesHash: await published() }).where(eq(appStacks.id, stack.id));
      };
      const address = eq(appStackDomains.stackId, stack.id);
      await settle();

      // t0: compression is turned on; the refresh is queued and runs.
      await db().update(appStackDomains).set({ compression: true }).where(address);
      await obs.reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toHaveLength(1);
      await settle();

      // t0 + 1 min: a path to the other entry point, which is healthy.
      await db()
        .update(appStackDomains)
        .set({ pathRoutes: [{ pathPrefix: "/api", componentKey: "cache", port: 6379, stripPrefix: false }] })
        .where(address);
      await obs.reconcileOnce(at(1));
      expect(await allDeploys(stack.id)).toHaveLength(2);
      await settle();

      // Only health changes from here: the five minutes hold again.
      cache = "stopped";
      await obs.reconcileOnce(at(2));
      expect(await allDeploys(stack.id)).toHaveLength(2);
      expect(mutatingCalls()).toEqual([]);
    });

    it("an option saved while a refresh is queued, which that refresh did not read, is refreshed by the next pass at once", async () => {
      const obs = observer();
      const stack = await seedStack({ status: "running", domains: [{ hostname: "late.example.com" }] });
      await obs.reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toHaveLength(1);
      // The save lands after the refresh read the addresses: it publishes them as they were.
      await db().update(appStackDomains).set({ compression: true }).where(eq(appStackDomains.stackId, stack.id));
      const appliedRoutesHash = appStackRoutesHash(
        appStackRoutePlan({
          plan: stack.plan,
          domains: (await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id))).map((r) => ({ ...r, compression: false })),
          include: new Set(["app"]),
          now: NOW,
          acmeEnabled: true,
        }).entries,
      );
      await db().update(operations).set({ status: "succeeded", completedAt: NOW }).where(eq(operations.resourceId, stack.id));
      await db().update(appStacks).set({ status: "running", appliedRoutesHash }).where(eq(appStacks.id, stack.id));

      await obs.reconcileOnce(at(1));
      expect(await allDeploys(stack.id)).toHaveLength(2);
      expect(mutatingCalls()).toEqual([]);
    });

    it("after a failed refresh the loop waits the 10 minutes only for the addresses that refresh was queued with", async () => {
      const obs = observer();
      const stack = await seedStack({ status: "running", domains: [{ hostname: "pause.example.com" }] });
      /** The refresh fails a minute later: the stack reads degraded and the old routes (none) stay. */
      const fail = async (minute: number) => {
        await db().update(operations).set({ status: "failed", completedAt: at(minute) }).where(eq(operations.resourceId, stack.id));
        await db().update(appStacks).set({ status: "degraded" }).where(eq(appStacks.id, stack.id));
      };

      await obs.reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toHaveLength(1);
      await fail(1);
      await obs.reconcileOnce(at(2));
      expect(await allDeploys(stack.id)).toHaveLength(1);

      // An option saved meanwhile (accepted while that refresh was queued) is not a retry of it: no wait.
      await db().update(appStackDomains).set({ compression: true }).where(eq(appStackDomains.stackId, stack.id));
      await obs.reconcileOnce(at(3));
      expect(await allDeploys(stack.id)).toHaveLength(2);

      // That one fails too: the same addresses wait again.
      await fail(4);
      await obs.reconcileOnce(at(5));
      expect(await allDeploys(stack.id)).toHaveLength(2);
      expect(mutatingCalls()).toEqual([]);
    });

    it("after a restart of the API, an option saved since the last publication does not wait the 10 minutes of a failed action", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "restart.example.com" }] });
      const rows = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
      const appliedRoutesHash = await routesOf(stack.id, ["restart.example.com"]);
      const appliedAddressesHash = appStackAddressesHash(rows, appliedRoutesHash);
      await db().update(appStacks).set({ appliedRoutesHash, appliedAddressesHash }).where(eq(appStacks.id, stack.id));
      await insertOperation(stack.id, "failed", at(-5));

      // A restarted API remembers no queued refresh: the stored fingerprint says what was published.
      await db().update(appStackDomains).set({ compression: true }).where(eq(appStackDomains.stackId, stack.id));
      await observer().reconcileOnce(NOW);
      expect(await deploys(stack.id)).toHaveLength(1);

      // A failed refresh of what is published already (only health moved) still waits.
      const other = await seedStack({ status: "running", domains: [{ hostname: "restart-same.example.com" }] });
      const same = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, other.id));
      await db().update(appStacks).set({ appliedRoutesHash: null, appliedAddressesHash: appStackAddressesHash(same, null) }).where(eq(appStacks.id, other.id));
      await insertOperation(other.id, "failed", at(-5));
      await observer().reconcileOnce(NOW);
      expect(await deploys(other.id)).toEqual([]);
      expect(mutatingCalls()).toEqual([]);
    });

    // Issue #113: the release before the fingerprint left applications with a routes hash and no fingerprint (or neither).
    it("routes published before the fingerprint existed are refreshed once, even when they match the addresses; the refresh stores it and the loop ends", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "older.example.com" }] });
      const appliedRoutesHash = await routesOf(stack.id, ["older.example.com"]);
      await db().update(appStacks).set({ appliedRoutesHash }).where(eq(appStacks.id, stack.id));

      await observer().reconcileOnce(NOW);

      const [op, ...more] = await deploys(stack.id);
      expect(more).toEqual([]);
      expect(op).toMatchObject({ requestedByUserId: null, lockKey: `stack:${stack.id}` });
      expect(op!.idempotencyKey).toMatch(/^sys_routes_[0-9a-f]{32}$/);
      expect(triggerAsync).toHaveBeenCalledTimes(1);
      // While it is queued no other is: the stack holds one action at a time.
      await observer().reconcileOnce(at(1));
      expect(await allDeploys(stack.id)).toHaveLength(1);

      // What the routes-only deploy leaves behind: the same routes, and the fingerprint of the addresses they were made from.
      const rows = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
      await db().update(operations).set({ status: "succeeded", completedAt: at(2) }).where(eq(operations.resourceId, stack.id));
      await db().update(appStacks).set({ status: "running", appliedAddressesHash: appStackAddressesHash(rows, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));
      for (const minute of [3, 9, 30]) await observer().reconcileOnce(at(minute));
      expect(await allDeploys(stack.id)).toHaveLength(1);
      expect(triggerAsync).toHaveBeenCalledTimes(1);
      expect(mutatingCalls()).toEqual([]);
    });

    it("an application with an address and neither routes nor a fingerprint recorded does not wait out the pause after a failed action", async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "unrecorded.example.com" }] });
      await insertOperation(stack.id, "failed", at(-5));

      await observer().reconcileOnce(NOW);

      expect(await deploys(stack.id)).toHaveLength(1);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a stopped application, one never installed and one with no address queue nothing when neither routes nor a fingerprint are recorded", async () => {
      const stopped = await seedStack({ status: "stopped", domains: [{ hostname: "stopped-unrecorded.example.com" }] });
      const draft = await seedStack({ status: "draft", applied: false, domains: [{ hostname: "draft-unrecorded.example.com" }] });
      await insertOperation(draft.id, "failed", at(-5));
      const bare = await seedStack({ status: "running" });

      for (const now of [NOW, at(11)]) await observer().reconcileOnce(now);

      for (const stack of [stopped, draft, bare]) expect(await deploys(stack.id)).toEqual([]);
      expect(triggerAsync).not.toHaveBeenCalled();
    });

    // Issue #275: a change the route file does not show, saved while a refresh ran or after one that failed.
    /** A running application whose redirecting address changed its compression after the last publication: the route file is right, the stored fingerprint is not. */
    const compressionMissed = async () => {
      const stack = await seedStack({ status: "running", domains: [{ hostname: "missed.example.com" }, { hostname: "missed-old.example.com" }] });
      const target = (await db().select().from(appStackDomains).where(eq(appStackDomains.hostname, "missed.example.com")))[0]!;
      await db().update(appStackDomains).set({ redirectToDomainId: target.id }).where(eq(appStackDomains.hostname, "missed-old.example.com"));
      const hostnames = ["missed.example.com", "missed-old.example.com"];
      const appliedRoutesHash = await routesOf(stack.id, hostnames);
      await db().update(appStacks).set({ appliedRoutesHash, appliedAddressesHash: await fingerprintOf(stack.id, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));
      await db().update(appStackDomains).set({ compression: true }).where(eq(appStackDomains.hostname, "missed-old.example.com"));
      // A redirect publishes only its destination: the option changes the fingerprint and not the routes.
      expect(await routesOf(stack.id, hostnames)).toBe(appliedRoutesHash);
      expect(await fingerprintOf(stack.id, appliedRoutesHash)).not.toBe((await db().select().from(appStacks).where(eq(appStacks.id, stack.id)))[0]!.appliedAddressesHash);
      return { stack, appliedRoutesHash };
    };

    it("a saved change that the route file does not show gets one routes-only refresh on the next pass, and no route file is written", async () => {
      const { stack } = await compressionMissed();

      await observer().reconcileOnce(NOW);

      const [op, ...more] = await deploys(stack.id);
      expect(more).toEqual([]);
      expect(op).toMatchObject({ requestedByUserId: null, lockKey: `stack:${stack.id}` });
      expect(op!.idempotencyKey).toMatch(/^sys_routes_[0-9a-f]{32}$/);
      expect(triggerAsync).toHaveBeenCalledTimes(1);
      expect(mutatingCalls()).toEqual([]);
    });

    it("once that refresh has recorded the fingerprint, the passes after it queue nothing", async () => {
      const { stack, appliedRoutesHash } = await compressionMissed();
      await observer().reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toHaveLength(1);

      // What the routes-only deploy leaves behind: the same routes, and the fingerprint of the rows it read.
      await db().update(operations).set({ status: "succeeded", completedAt: at(1) }).where(eq(operations.resourceId, stack.id));
      await db().update(appStacks).set({ status: "running", appliedAddressesHash: await fingerprintOf(stack.id, appliedRoutesHash) }).where(eq(appStacks.id, stack.id));
      for (const minute of [2, 9, 30]) await observer().reconcileOnce(at(minute));

      expect(await allDeploys(stack.id)).toHaveLength(1);
      expect(triggerAsync).toHaveBeenCalledTimes(1);
      expect(mutatingCalls()).toEqual([]);
    });

    it("a refresh of it that failed is retried only after the 10 minutes", async () => {
      const { stack } = await compressionMissed();
      const obs = observer();
      await obs.reconcileOnce(NOW);
      expect(await allDeploys(stack.id)).toHaveLength(1);

      // The refresh fails on its status read: nothing is recorded and the stack reads degraded.
      await db().update(operations).set({ status: "failed", completedAt: at(1) }).where(eq(operations.resourceId, stack.id));
      await db().update(appStacks).set({ status: "degraded" }).where(eq(appStacks.id, stack.id));
      for (const minute of [2, 10]) await obs.reconcileOnce(at(minute));
      expect(await allDeploys(stack.id)).toHaveLength(1);

      await obs.reconcileOnce(at(12));
      expect(await allDeploys(stack.id)).toHaveLength(2);
      expect(mutatingCalls()).toEqual([]);
    });
  });
});
