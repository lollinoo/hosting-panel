import {
  appTemplates,
  archiveAppTemplate,
  appTemplateVersions,
  asc,
  createDatabaseClient,
  eq,
  updateAppTemplate,
  type DatabaseClient,
} from "@hosting-panel/database";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { createControlPlaneApp, type CreateControlPlaneAppOptions } from "../src/create-app.js";

// Issue #350: an administrator's template holds the slug a later release gives to a built-in. Every boot of this file owns
// the same PGlite (as a restarted API owns the same database), so the tests run in order.
const shared = vi.hoisted(() => ({ client: null as DatabaseClient | null }));
vi.mock("@hosting-panel/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hosting-panel/database")>();
  return {
    ...actual,
    createDatabaseClient: (config: Parameters<typeof actual.createDatabaseClient>[0]): DatabaseClient => {
      shared.client ??= actual.createDatabaseClient(config);
      return { ...shared.client, close: async () => undefined };
    },
  };
});

const KEY = Buffer.alloc(32, 11);
const ADMIN_TEMPLATE_ID = "atpl_admin_valkey";
const boot = (options: CreateControlPlaneAppOptions = {}) =>
  createControlPlaneApp({ listen: false, secretsMasterKey: KEY, terminalSweepIntervalMs: null, ...options });
const db = () => shared.client!.db;
const templateIds = async () => (await db().select().from(appTemplates).orderBy(asc(appTemplates.id))).map((t) => t.id);

describe("an API start while another template holds the slug of a built-in (issue #350)", () => {
  let warn: MockInstance<typeof console.warn>;
  const skippedWarnings = (): Record<string, unknown>[] =>
    warn.mock.calls
      .map(([line]) => (typeof line === "string" ? (JSON.parse(line) as Record<string, unknown>) : {}))
      .filter((entry) => entry["event"] === "app_template_built_in_skipped");

  beforeAll(async () => {
    const client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    // What an earlier release let an administrator create: a template of their own called valkey, with no built-in yet.
    await db().insert(appTemplates).values({ id: ADMIN_TEMPLATE_ID, slug: "valkey", name: "Il mio Valkey", category: "database" });
  }, 120_000);

  afterEach(() => {
    warn?.mockRestore();
  });

  afterAll(async () => {
    await shared.client?.close();
  });

  it("starts, seeds the other five built-ins, leaves the template alone and logs one warning for the slug", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await boot();
    try {
      expect(await templateIds()).toEqual([
        "atpl_admin_valkey",
        "atpl_http_cache",
        "atpl_mariadb",
        "atpl_postgresql",
        "atpl_wordpress_mariadb",
        "atpl_worker_storage",
      ]);
      const [mine] = await db().select().from(appTemplates).where(eq(appTemplates.id, ADMIN_TEMPLATE_ID));
      expect(mine).toMatchObject({ slug: "valkey", name: "Il mio Valkey", builtIn: false, defaultVersionId: null });
      expect(await db().select().from(appTemplateVersions).where(eq(appTemplateVersions.templateId, "atpl_valkey"))).toEqual([]);
      const warnings = skippedWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ slug: "valkey" });
      const line = JSON.stringify(warnings[0]);
      expect(line).toContain("Another application template holds this slug");
      expect(line).toContain("administrator's template page");
      expect(line).not.toMatch(/atpl_|\//); // no template id, no path
    } finally {
      await app.close();
    }
  });

  it("starts again with the same result and the same single warning", async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const before = await templateIds();
    const app = await boot();
    try {
      expect(await templateIds()).toEqual(before);
      expect(skippedWarnings().map((w) => w["slug"])).toEqual(["valkey"]);
    } finally {
      await app.close();
    }
  });

  it("adds the built-in at the first start after the other template, archived since, is renamed, without a warning", async () => {
    // The administrator archived it before: it keeps its slug and the built-in stays out, until its slug alone is changed.
    await archiveAppTemplate(db(), ADMIN_TEMPLATE_ID);
    await updateAppTemplate(db(), { templateId: ADMIN_TEMPLATE_ID, slug: "valkey-mio" });
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await boot();
    try {
      expect(await templateIds()).toContain("atpl_valkey");
      expect(skippedWarnings()).toEqual([]);
      const [added] = await db().select().from(appTemplates).where(eq(appTemplates.id, "atpl_valkey"));
      expect(added).toMatchObject({ slug: "valkey", builtIn: true, defaultVersionId: "atv_valkey_2" });
      const [mine] = await db().select().from(appTemplates).where(eq(appTemplates.id, ADMIN_TEMPLATE_ID));
      expect(mine).toMatchObject({ slug: "valkey-mio", name: "Il mio Valkey", enabled: false });
      expect(mine!.archivedAt).toBeInstanceOf(Date);
    } finally {
      await app.close();
    }
  });
});
