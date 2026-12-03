import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// A backup every night (ADR-0038 K12, migration 0037): the switch of an application and a kind of backup of its own.
// Additive: the previous release never names the table and never writes the kind.
const dir = resolveMigrationsDirectory();
const M0037 = "0037_app_stack_backup_schedule.sql";
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const read = (file: string) => readFileSync(path.join(dir, file), "utf8");
const HASH = `'${"a".repeat(64)}'`;

const SEED = `
  INSERT INTO platform_installations (id, name) VALUES ('pi','pi');
  INSERT INTO hosts (id, platform_installation_id, name, hostname, ipv4_address, total_cpu_milli, total_memory_bytes, total_storage_bytes)
    VALUES ('h','pi','h','panel.example','192.0.2.1',1000,'1','1');
  INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('o','pi','o','o'),('o2','pi','o2','o2');
  INSERT INTO host_allocations (id, host_id, organization_id) VALUES ('a','h','o'),('a2','h','o2');
  INSERT INTO users (id, email, name) VALUES ('u_one','one@example.test','One');
  INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_a','alpha','Alpha','web');
  INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
    VALUES ('atv_a1','atpl_a',1,'x',1,'{}',${HASH});
  INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name)
    VALUES ('stk_a','o','a','atpl_a','atv_a1','Stack A'),('stk_b','o2','a2','atpl_a','atv_a1','Stack B');`;

const backup = (id: string, kind: string) =>
  `INSERT INTO app_stack_backups (id, stack_id, organization_id, kind, status, operation_id, volume_keys)
     VALUES ('${id}','stk_a','o','${kind}','succeeded','op_${id}','["data"]')`;

let pg: PGlite;
const rows = async <T = Record<string, unknown>>(query: string): Promise<T[]> => (await pg.query<T>(query)).rows;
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
    if (file >= M0037) break;
    await pg.exec(read(file));
  }
  await pg.exec(SEED);
  await pg.exec(backup("sbak_old", "manual"));
}, 120_000);

afterAll(async () => {
  await pg.close();
});

describe("0036 an application can be saved every night", () => {
  it("the previous release refuses the kind and has no table for the switch", async () => {
    expect(await refused(backup("sbak_before", "scheduled"))).toMatch(/app_stack_backups_kind_check/);
    expect(await rows("SELECT to_regclass('public.app_stack_backup_schedules') AS reg")).toEqual([{ reg: null }]);
  });

  it("runs again unchanged and keeps every backup that exists", async () => {
    await pg.exec(read(M0037));
    const before = await rows("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name");
    await pg.exec(read(M0037));
    expect(await rows("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name")).toEqual(before);
    expect(await rows("SELECT id, kind FROM app_stack_backups")).toEqual([{ id: "sbak_old", kind: "manual" }]);
  });

  it("the check on the kind accepts the three kinds and nothing else", async () => {
    for (const kind of ["manual", "pre_restore", "scheduled"]) {
      expect(await refused(backup(`sbak_${kind}`, kind)), kind).toBeNull();
    }
    expect(await refused(backup("sbak_other", "nightly"))).toMatch(/app_stack_backups_kind_check/);
  });

  it("the table of the switch exists, off by default, and the previous release's inserts do not meet it", async () => {
    expect(await rows("SELECT to_regclass('public.app_stack_backup_schedules') AS reg")).toEqual([{ reg: "app_stack_backup_schedules" }]);
    await pg.exec("INSERT INTO app_stack_backup_schedules (stack_id, organization_id) VALUES ('stk_a','o')");
    expect(await rows("SELECT stack_id, enabled, enabled_at, last_run_on, last_skip, updated_by FROM app_stack_backup_schedules")).toEqual([
      { stack_id: "stk_a", enabled: false, enabled_at: null, last_run_on: null, last_skip: null, updated_by: null },
    ]);
  });

  it("one row per application, bound to its own organization, with a skip reason from the closed list", async () => {
    expect(await refused("INSERT INTO app_stack_backup_schedules (stack_id, organization_id) VALUES ('stk_a','o')")).toMatch(/duplicate key|pkey/);
    expect(await refused("INSERT INTO app_stack_backup_schedules (stack_id, organization_id) VALUES ('stk_b','o')")).toMatch(/fk_app_stack_backup_schedules_stack_org/);
    expect(await refused("INSERT INTO app_stack_backup_schedules (stack_id, organization_id) VALUES ('stk_missing','o')")).toMatch(/foreign key/);
    for (const reason of ["operation_in_progress", "degraded", "failed", "unknown", "no_data", "no_space", "not_ready", "queue_failed"]) {
      expect(await refused(`UPDATE app_stack_backup_schedules SET last_run_on = '2026-12-02', last_skip = '${reason}' WHERE stack_id = 'stk_a'`), reason).toBeNull();
    }
    expect(await refused("UPDATE app_stack_backup_schedules SET last_skip = 'a path' WHERE stack_id = 'stk_a'")).toMatch(/last_skip/);
    // A skip belongs to a night.
    expect(await refused("UPDATE app_stack_backup_schedules SET last_run_on = NULL, last_skip = 'no_space' WHERE stack_id = 'stk_a'")).toMatch(/ck_app_stack_backup_schedules_skip/);
  });

  it("the row goes with its application and keeps the user's id only while the user exists", async () => {
    await pg.exec("UPDATE app_stack_backup_schedules SET updated_by = 'u_one', last_run_on = NULL, last_skip = NULL WHERE stack_id = 'stk_a'");
    await pg.exec("DELETE FROM users WHERE id = 'u_one'");
    expect(await rows("SELECT updated_by FROM app_stack_backup_schedules")).toEqual([{ updated_by: null }]);
    await pg.exec("INSERT INTO app_stack_backup_schedules (stack_id, organization_id) VALUES ('stk_b','o2')");
    await pg.exec("DELETE FROM app_stack_backups WHERE stack_id = 'stk_b'");
    await pg.exec("DELETE FROM app_stacks WHERE id = 'stk_b'");
    expect(await rows("SELECT stack_id FROM app_stack_backup_schedules")).toEqual([{ stack_id: "stk_a" }]);
  });
});
