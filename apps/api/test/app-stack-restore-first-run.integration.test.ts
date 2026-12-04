/**
 * An application that opens its first-time setup in the browser (the built-in WordPress, #51, ADR-0036 §8.11) keeps its
 * addresses behind a password until the owner did that setup. A backup taken before it holds no account: restored while
 * an address is open to all, it would show the setup page again to whoever arrives first (#374). Through HTTP, on the
 * backend where backups exist, with the real worker and the executor simulator.
 */
import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, isTerminalOperationStatus } from "@hosting-panel/contracts";
import {
  appStackBackups,
  appStackDomains,
  appStacks,
  backupTargets,
  builtInAppTemplateItems,
  ensureBuiltInAppTemplates,
  eq,
  getPolicy,
  operations,
  resourceQuotas,
  setPolicyTargets,
} from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppStackObserverService } from "../src/app-stacks/app-stack-observer.service.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

const WORDPRESS = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "wordpress-mariadb")!;
/** Not a template that asks for the setup in the browser: the built-in HTTP site, with one data volume to save and an address on `web`. */
const SITE_SOURCE = APP_BUILT_IN_TEMPLATES[0]!.source
  .replace("    expose:\n      - 8080\n", "    volumes:\n      - data:/srv/data\n    expose:\n      - 8080\n")
  .replace("x-hp-ingress:", "volumes:\n  data: {}\nx-hp-ingress:");
const LOCAL = `bkt_${"8".repeat(32)}`;
const GUARD = { username: "setup", password: "Setup-Canary-Pass-0001" };
const OFF = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };

function expectBlocked(res: Reply): void {
  expect(res.status, res.raw).toBe(409);
  expect(res.body.error.code).toBe("RESOURCE_LOCKED");
  expect(res.body.error.details).toEqual([expect.objectContaining({ field: "backupId", reason: "protection_required" })]);
  // In plain words, and naming nothing of the server.
  expect(res.body.error.message).toMatch(/password/);
  expect(res.raw).not.toMatch(/wordpress|apr1|docker|traefik/i);
}

describe("a restore of data from before the first-time setup of an application (#374)", () => {
  let h: AppStackHarness;
  let site: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ runtimeBackend: "linux-systemd", allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await ensureBuiltInAppTemplates(h.dbClient.db, builtInAppTemplateItems());
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    expect((await h.call(h.adminToken, "PATCH", `/v1/admin/app-templates/${WORDPRESS.templateId}`, { enabled: true })).status).toBe(200);
    site = (await h.publish(SITE_SOURCE)).versionId;
    await h.dbClient.db.insert(backupTargets).values({ id: LOCAL, kind: "local", name: "Deposito" });
    await setPolicyTargets(h.dbClient.db, (await getPolicy(h.dbClient.db, "default_site")).id, [LOCAL]);
    // The DNS pass is not under test here: a domain write must not look anything up.
    vi.spyOn(h.app.nestApp.get(AppStackObserverService), "reconcileStack").mockResolvedValue(undefined);
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  }, 60_000);

  const db = () => h.dbClient.db;
  const stacksPath = (tail = "") => `/v1/organizations/${h.a.orgId}/app-stacks${tail}`;
  const idem = () => ({ "Idempotency-Key": randomUUID() });
  const host = (label: string) => `${label}-${randomUUID().slice(0, 8)}.example.test`;
  const stackRow = async (stackId: string) => (await db().select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const opsOf = (stackId: string) => db().select().from(operations).where(eq(operations.resourceId, stackId));
  const rowsOf = (stackId: string) => db().select().from(appStackBackups).where(eq(appStackBackups.stackId, stackId));
  const addresses = (stackId: string) => db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));

  async function settle(stackId: string): Promise<string> {
    const worker = h.app.nestApp.get(OutboxWorkerService);
    for (let round = 0; round < 12; round += 1) {
      await worker.processPendingOnce();
      if ((await opsOf(stackId)).every((op) => isTerminalOperationStatus(op.status))) break;
    }
    expect((await opsOf(stackId)).filter((op) => !isTerminalOperationStatus(op.status))).toEqual([]);
    return (await stackRow(stackId)).status;
  }

  /** An application of the template, installed and then stopped (a stopped application takes address changes at once). */
  async function stopped(versionId: string): Promise<{ stackId: string; name: string }> {
    const name = `app-${randomUUID().slice(0, 8)}`;
    const res = await h.call(h.a.token, "POST", stacksPath(), { templateVersionId: versionId, name, deploy: true }, idem());
    expect(res.status, res.raw).toBe(202);
    const stackId = res.body.data.stackId as string;
    expect(await settle(stackId)).toBe("running");
    expect((await h.call(h.a.token, "POST", stacksPath(`/${stackId}/stop`), {}, idem())).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
    return { stackId, name };
  }

  /** `componentKey` and `port` are the ones the template serves. */
  async function address(stackId: string, served: { componentKey: string; port: number }, protection?: typeof GUARD): Promise<string> {
    const res = await h.call(h.a.token, "POST", stacksPath(`/${stackId}/domains`), {
      hostname: host("site"),
      ...served,
      ...(protection ? { protection } : {}),
    });
    expect(res.status, res.raw).toBe(201);
    return res.body.data[0].id as string;
  }
  const route = (stackId: string, domainId: string, body: Json) => h.call(h.a.token, "PATCH", stacksPath(`/${stackId}/domains/${domainId}`), body);

  async function saved(stackId: string): Promise<string> {
    const res = await h.call(h.a.token, "POST", stacksPath(`/${stackId}/backups`), {}, idem());
    expect(res.status, res.raw).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
    const done = (await rowsOf(stackId)).filter((row) => row.kind === "manual").sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
    expect(done[0]!.status).toBe("succeeded");
    return done[0]!.id;
  }
  const restore = (stackId: string, backupId: string, confirmName: string) =>
    h.call(h.a.token, "POST", stacksPath(`/${stackId}/backups/${backupId}/restore`), { confirmName }, idem());

  const WORDPRESS_SERVED = { componentKey: "wordpress", port: 80 };
  const SITE_SERVED = { componentKey: "web", port: 8080 };

  it("refuses the restore of a backup made before the setup while an address is open to all; it writes nothing, and says what to do", async () => {
    const { stackId, name } = await stopped(WORDPRESS.versionId);
    const domainId = await address(stackId, WORDPRESS_SERVED, GUARD);
    const backupId = await saved(stackId);
    expect((await rowsOf(stackId))[0]).toMatchObject({ hadOpenAddress: false });
    // The setup is done and the customer opens the address to everyone: the backup is older than the account.
    expect((await route(stackId, domainId, OFF)).status).toBe(200);

    const before = { ops: (await opsOf(stackId)).length, backups: (await rowsOf(stackId)).length };
    expectBlocked(await restore(stackId, backupId, name));
    expect({ ops: (await opsOf(stackId)).length, backups: (await rowsOf(stackId)).length }).toEqual(before);
    expect((await stackRow(stackId)).status).toBe("stopped");
    expect((await rowsOf(stackId)).find((row) => row.id === backupId)).toMatchObject({ restoreOperationId: null, restoreStatus: null });

    // Behind a password again, the same restore is accepted.
    expect((await route(stackId, domainId, { ...OFF, protection: GUARD })).status).toBe(200);
    const res = await restore(stackId, backupId, name);
    expect(res.status, res.raw).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
    const done = await rowsOf(stackId);
    expect(done.find((row) => row.id === backupId)).toMatchObject({ restoreStatus: "succeeded" });
    // The safety backup of the restore saw no address open: it is the same refusal if it is restored while one is.
    expect(done.find((row) => row.kind === "pre_restore")).toMatchObject({ hadOpenAddress: false });
  });

  it("accepts a restore when every live address has a password, or when the application has none", async () => {
    const { stackId, name } = await stopped(WORDPRESS.versionId);
    const early = await saved(stackId);
    expect((await rowsOf(stackId))[0]).toMatchObject({ hadOpenAddress: false });
    // No address at all: nothing is open.
    expect((await restore(stackId, early, name)).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");

    // Two addresses, both behind a password.
    await address(stackId, WORDPRESS_SERVED, GUARD);
    await address(stackId, WORDPRESS_SERVED, GUARD);
    expect((await addresses(stackId)).every((row) => row.accessPasswordHash !== null)).toBe(true);
    expect((await restore(stackId, early, name)).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
  });

  it("accepts the restore of a backup made while an address was open to all, and treats one made before the change as made with none", async () => {
    const { stackId, name } = await stopped(WORDPRESS.versionId);
    const domainId = await address(stackId, WORDPRESS_SERVED, GUARD);
    expect((await route(stackId, domainId, OFF)).status).toBe(200);
    const later = await saved(stackId);
    expect((await rowsOf(stackId)).find((row) => row.id === later)).toMatchObject({ hadOpenAddress: true });
    expect((await restore(stackId, later, name)).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");

    // A backup of the release before this one has no mark: it is refused as one that saw no open address.
    await db().update(appStackBackups).set({ hadOpenAddress: null }).where(eq(appStackBackups.id, later));
    expectBlocked(await restore(stackId, later, name));
    expect((await route(stackId, domainId, { ...OFF, protection: GUARD })).status).toBe(200);
    expect((await restore(stackId, later, name)).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
  });

  it("leaves an application of another template as it was: its backup is restored while an address is open to all", async () => {
    const { stackId, name } = await stopped(site);
    const early = await saved(stackId);
    expect((await rowsOf(stackId))[0]).toMatchObject({ hadOpenAddress: false });
    await address(stackId, SITE_SERVED);
    expect((await addresses(stackId)).some((row) => row.accessPasswordHash === null)).toBe(true);
    const res = await restore(stackId, early, name);
    expect(res.status, res.raw).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
  });
});
