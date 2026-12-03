import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// The primary address of an application (ADR-0037 R14, migration 0042): one flag per stack, one flagged address at most.
// Additive: the previous release never names the column, and its writes cannot be refused by it.
const dir = resolveMigrationsDirectory();
const M0042 = "0042_app_stack_primary_address.sql";
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const read = (file: string) => readFileSync(path.join(dir, file), "utf8");
const HASH = `'${"a".repeat(64)}'`;

// stk_a: the oldest address redirects and one older than the best is being removed, so the backfill skips both.
// stk_b: two addresses created at the same instant, the host name decides. stk_c: only an address being removed.
// stk_d: no address at all.
const SEED = `
  INSERT INTO platform_installations (id, name) VALUES ('pi','pi');
  INSERT INTO hosts (id, platform_installation_id, name, hostname, ipv4_address, total_cpu_milli, total_memory_bytes, total_storage_bytes)
    VALUES ('h','pi','h','panel.example','192.0.2.1',1000,'1','1');
  INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('o','pi','o','o');
  INSERT INTO host_allocations (id, host_id, organization_id) VALUES ('a','h','o');
  INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_a','alpha','Alpha','web');
  INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
    VALUES ('atv_a1','atpl_a',1,'x',1,'{}',${HASH});
  INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name)
    VALUES ('stk_a','o','a','atpl_a','atv_a1','A'),('stk_b','o','a','atpl_a','atv_a1','B'),
           ('stk_c','o','a','atpl_a','atv_a1','C'),('stk_d','o','a','atpl_a','atv_a1','D');
  INSERT INTO app_stack_components (stack_id, organization_id, component_key)
    VALUES ('stk_a','o','web'),('stk_b','o','web'),('stk_c','o','web'),('stk_d','o','web');
  INSERT INTO app_stack_domains (id, stack_id, organization_id, component_key, internal_port, hostname, created_at)
    VALUES ('sdom_mid','stk_a','o','web',8080,'mid.example','2026-02-01T10:00:00Z'),
           ('sdom_new','stk_a','o','web',8080,'new.example','2026-03-03T10:00:00Z'),
           ('sdom_b2','stk_b','o','web',8080,'b-two.example','2026-04-01T10:00:00Z'),
           ('sdom_b1','stk_b','o','web',8080,'b-one.example','2026-04-01T10:00:00Z'),
           ('sdom_c1','stk_c','o','web',8080,'c-one.example','2026-01-01T10:00:00Z');
  INSERT INTO app_stack_domains (id, stack_id, organization_id, component_key, internal_port, hostname, created_at, redirect_to_domain_id)
    VALUES ('sdom_old','stk_a','o','web',8080,'old.example','2026-01-01T10:00:00Z','sdom_mid');
  INSERT INTO app_stack_domains (id, stack_id, organization_id, component_key, internal_port, hostname, created_at, removal_requested_at)
    VALUES ('sdom_gone','stk_a','o','web',8080,'gone.example','2026-01-15T10:00:00Z','2026-05-01T10:00:00Z');
  UPDATE app_stack_domains SET removal_requested_at = '2026-05-01T10:00:00Z' WHERE id = 'sdom_c1';`;

const COLUMNS = `SELECT table_name, column_name, data_type, is_nullable, column_default
  FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name`;

let pg: PGlite;
const rows = async <T = Record<string, unknown>>(query: string): Promise<T[]> => (await pg.query<T>(query)).rows;
const primaries = async () => (await rows<{ id: string }>("SELECT id FROM app_stack_domains WHERE is_primary ORDER BY id")).map((r) => r.id);
const refused = async (sql: string): Promise<string | null> => {
  try {
    await pg.exec(sql);
    return null;
  } catch (err) {
    return (err as { message: string }).message;
  }
};

beforeAll(async () => {
  pg = new PGlite();
  for (const file of files) {
    if (file >= M0042) break;
    await pg.exec(read(file));
  }
  await pg.exec(SEED);
}, 120_000);

afterAll(async () => {
  await pg.close();
});

describe("0042 an application has one primary address", () => {
  it("the previous schema has no flag", async () => {
    expect(await refused("SELECT is_primary FROM app_stack_domains")).toMatch(/is_primary/);
  });

  it("adds one column and one index, and runs again unchanged", async () => {
    const columns = async () => (await rows<Record<string, unknown>>(COLUMNS)).map((r) => JSON.stringify(r));
    const before = await columns();
    await pg.exec(read(M0042));
    const after = await columns();
    expect(after.filter((c) => !before.includes(c))).toEqual([
      JSON.stringify({ table_name: "app_stack_domains", column_name: "is_primary", data_type: "boolean", is_nullable: "NO", column_default: "false" }),
    ]);
    expect(before.filter((c) => !after.includes(c))).toEqual([]);
    await pg.exec(read(M0042));
    expect(await columns()).toEqual(after);
  });

  it("the backfill flags the oldest address that does not redirect and is not being removed, one per application", async () => {
    // stk_a: not sdom_old (redirects), not sdom_gone (being removed), the older of the two left. stk_b: same instant, the
    // host name decides. stk_c and stk_d: none.
    expect(await primaries()).toEqual(["sdom_b1", "sdom_mid"]);
  });

  it("running the migration again leaves the choice of the customer alone", async () => {
    await pg.exec("UPDATE app_stack_domains SET is_primary = FALSE WHERE id = 'sdom_mid'");
    await pg.exec("UPDATE app_stack_domains SET is_primary = TRUE WHERE id = 'sdom_new'");
    await pg.exec(read(M0042));
    expect(await primaries()).toEqual(["sdom_b1", "sdom_new"]);
  });

  it("the unique index is partial: one flagged address per application, any number of others", async () => {
    expect(await rows("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_app_stack_domains_one_primary'")).toEqual([
      { indexdef: expect.stringMatching(/CREATE UNIQUE INDEX uq_app_stack_domains_one_primary ON public\.app_stack_domains USING btree \(stack_id\) WHERE is_primary/) },
    ]);
    expect(await refused("UPDATE app_stack_domains SET is_primary = TRUE WHERE id = 'sdom_mid'")).toMatch(/uq_app_stack_domains_one_primary/);
    // Another application has its own primary.
    expect(await refused("UPDATE app_stack_domains SET is_primary = TRUE WHERE id = 'sdom_c1'")).toBeNull();
    // The flag moves: off first, then on.
    expect(await refused("UPDATE app_stack_domains SET is_primary = FALSE WHERE id = 'sdom_new'")).toBeNull();
    expect(await refused("UPDATE app_stack_domains SET is_primary = TRUE WHERE id = 'sdom_mid'")).toBeNull();
    expect(await primaries()).toEqual(["sdom_b1", "sdom_c1", "sdom_mid"]);
  });

  it("the previous release's statements are not refused: a new address is not flagged, and a flagged one can redirect or be marked", async () => {
    // Nothing in the table forbids a flagged address that redirects or is being removed: the previous release writes both
    // without knowing the column, and the repository settles the flag at the next change.
    expect(
      await refused(`INSERT INTO app_stack_domains (id, stack_id, organization_id, component_key, internal_port, hostname)
        VALUES ('sdom_rb','stk_d','o','web',8080,'rb.example')`),
    ).toBeNull();
    expect(await rows("SELECT is_primary FROM app_stack_domains WHERE id = 'sdom_rb'")).toEqual([{ is_primary: false }]);
    expect(await refused("UPDATE app_stack_domains SET redirect_to_domain_id = 'sdom_new' WHERE id = 'sdom_mid'")).toBeNull();
    expect(await refused("UPDATE app_stack_domains SET removal_requested_at = NOW() WHERE id = 'sdom_b1'")).toBeNull();
    expect(await refused("DELETE FROM app_stack_domains WHERE id = 'sdom_c1'")).toBeNull();
  });
});
