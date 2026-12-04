import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// ADR-0038 K10: the hp-update downgrade gate of infra/linux/lib/common.sh, its own SQL text run on the real schema.
const dir = resolveMigrationsDirectory();
const migrations = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const COMMON = readFileSync(path.resolve(dir, "../../../infra/linux/lib/common.sh"), "utf8");

function only(pattern: RegExp): string {
  const found = [...COMMON.matchAll(pattern)].map((m) => m[1]!);
  if (found.length !== 1) throw new Error(`${pattern} matches ${found.length} times in common.sh: the gate text moved`);
  return found[0]!;
}
const MIGRATIONS_SQL = only(/"(select filename from public\.schema_migrations where filename in \([^)]*\))"/g);
const PREDICATE_SQL = only(/"(select 'app-stack-backups' where exists \([^"]*\))"/g);
const STACKS_SQL = only(/"(select 'app-stacks' where exists \([^"]*\))"/g);
const SCHEDULE_SQL = only(/"(select 'app-backup-schedule' where exists \([^"]*\))"/g);
const TARGETS_SQL = only(/"(select 'app-backup-targets' where exists \([^"]*\))"/g);

const SEED = `
  INSERT INTO platform_installations (id, name) VALUES ('pi','pi');
  INSERT INTO hosts (id, platform_installation_id, name, hostname, ipv4_address, total_cpu_milli, total_memory_bytes, total_storage_bytes)
    VALUES ('h','pi','h','h.example','192.0.2.1',1000,'1','1');
  INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('o','pi','o','o');
  INSERT INTO host_allocations (id, host_id, organization_id) VALUES ('a','h','o');
  INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_t','tpl','Tpl','web');
  INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
    VALUES ('atv_t_1','atpl_t',1,'x',1,'{}','${"a".repeat(64)}');
  INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status)
    VALUES ('stk_one','o','a','atpl_t','atv_t_1','One','stopped');
  INSERT INTO app_stack_volumes (stack_id, organization_id, volume_key, status) VALUES ('stk_one','o','data','present');
  INSERT INTO backup_targets (id, kind, name, local_root) VALUES ('t_local','local','Local','/var/lib/hosting-panel/local-repos/t_local');`;

let pg: PGlite;
const ask = async (sql: string) => (await pg.query(sql)).rows.map((row) => Object.values(row as object));
const gate = () => ask(PREDICATE_SQL);
const backup = (id: string, status: string, stackId = "stk_one") =>
  pg.exec(
    `INSERT INTO app_stack_backups (id, stack_id, organization_id, kind, status, operation_id, volume_keys)
       VALUES ('${id}','${stackId}','o','manual','${status}','op_${id}','["data"]')`,
  );

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec("CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  for (const file of migrations) {
    await pg.exec(readFileSync(path.join(dir, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
  }
  await pg.exec(SEED);
});
afterAll(async () => {
  await pg.close();
});

describe("hp-update downgrade gate app-stack-backups", () => {
  it("the migrations query names 0027_app_stack_backups.sql as recorded", async () => {
    const files = (await pg.query<{ filename: string }>(MIGRATIONS_SQL)).rows.map((r) => r.filename);
    expect(files).toContain("0027_app_stack_backups.sql");
  });

  it("does not hold for an application that was never backed up", async () => {
    expect(await gate()).toEqual([]);
    expect(await ask(STACKS_SQL)).toEqual([["app-stacks"]]);
  });

  it.each(["running", "succeeded", "partial", "failed"])("holds while a %s backup exists, and no longer once it is gone", async (status) => {
    await backup("sbak_x", status);
    expect(await gate()).toEqual([["app-stack-backups"]]);
    await pg.exec("DELETE FROM app_stack_backups WHERE id = 'sbak_x'");
    expect(await gate()).toEqual([]);
  });

  it("holds for the backup of a deleted application, which the app-stacks gate no longer sees", async () => {
    await backup("sbak_kept", "succeeded");
    await pg.exec(
      `INSERT INTO app_stack_backup_copies (id, backup_id, target_id, status, snapshot_id) VALUES ('sbc_kept','sbak_kept','t_local','succeeded','${"a".repeat(64)}')`,
    );
    await pg.exec("DELETE FROM app_stack_volumes WHERE stack_id = 'stk_one'");
    await pg.exec("UPDATE app_stacks SET status = 'deleted', deleted_at = now() WHERE id = 'stk_one'");
    expect(await ask(STACKS_SQL)).toEqual([]);
    expect(await gate()).toEqual([["app-stack-backups"]]);
    // the row of the application can even be absent: the backups have no foreign key to it
    await backup("sbak_orphan", "succeeded", "stk_never");
    await pg.exec("DELETE FROM app_stack_backups WHERE id = 'sbak_kept'");
    expect(await gate()).toEqual([["app-stack-backups"]]);
    expect((await pg.query("SELECT id FROM app_stack_backup_copies")).rows).toEqual([]);
    await pg.exec("DELETE FROM app_stack_backups");
    expect(await gate()).toEqual([]);
  });

  it("names the schema and never schema_migrations (the psql stub of features-gate.test.ts)", () => {
    expect(PREDICATE_SQL).toContain("public.");
    expect(PREDICATE_SQL).not.toContain("schema_migrations");
  });
});

// ADR-0038 K12: the feature of the nightly backup (migration 0037).
describe("hp-update downgrade gate app-backup-schedule", () => {
  const schedule = () => ask(SCHEDULE_SQL);
  const stack = (id: string) =>
    pg.exec(
      `INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status)
         VALUES ('${id}','o','a','atpl_t','atv_t_1','${id}','stopped')`,
    );
  const switchOn = (id: string, enabled: boolean) =>
    pg.exec(`INSERT INTO app_stack_backup_schedules (stack_id, organization_id, enabled) VALUES ('${id}','o',${enabled})`);
  const nightly = (id: string, stackId: string) =>
    pg.exec(
      `INSERT INTO app_stack_backups (id, stack_id, organization_id, kind, status, operation_id, volume_keys)
         VALUES ('${id}','${stackId}','o','scheduled','succeeded','op_${id}','["data"]')`,
    );

  it("the migrations query names 0037_app_stack_backup_schedule.sql as recorded", async () => {
    const files = (await pg.query<{ filename: string }>(MIGRATIONS_SQL)).rows.map((r) => r.filename);
    expect(files).toContain("0037_app_stack_backup_schedule.sql");
  });

  it("does not hold while no switch is on, whether the row says off or there is no row", async () => {
    await stack("stk_night");
    expect(await schedule()).toEqual([]);
    await switchOn("stk_night", false);
    expect(await schedule()).toEqual([]);
  });

  it("holds while the switch of an application that exists is on, and no longer once it is off", async () => {
    await pg.exec("UPDATE app_stack_backup_schedules SET enabled = true WHERE stack_id = 'stk_night'");
    expect(await schedule()).toEqual([["app-backup-schedule"]]);
    await pg.exec("UPDATE app_stack_backup_schedules SET enabled = false WHERE stack_id = 'stk_night'");
    expect(await schedule()).toEqual([]);
  });

  it("does not hold for a switch left on in a deleted application, which no night saves", async () => {
    await pg.exec("UPDATE app_stack_backup_schedules SET enabled = true WHERE stack_id = 'stk_night'");
    await pg.exec("UPDATE app_stacks SET status = 'deleted', deleted_at = now() WHERE id = 'stk_night'");
    expect(await schedule()).toEqual([]);
  });

  it("holds while a backup of the nightly kind exists, also of an application that is gone, and not for a manual one", async () => {
    await backup("sbak_hand", "succeeded", "stk_night");
    expect(await schedule()).toEqual([]);
    await nightly("sbak_night", "stk_night");
    expect(await schedule()).toEqual([["app-backup-schedule"]]);
    await pg.exec("DELETE FROM app_stack_backups WHERE id = 'sbak_night'");
    // the backups have no foreign key to the application: one of an application with no row counts
    await nightly("sbak_orphan_night", "stk_never");
    expect(await schedule()).toEqual([["app-backup-schedule"]]);
    await pg.exec("DELETE FROM app_stack_backups");
    expect(await schedule()).toEqual([]);
  });

  it("names the schema and never schema_migrations (the psql stub of features-gate.test.ts)", () => {
    expect(SCHEDULE_SQL).toContain("public.");
    expect(SCHEDULE_SQL).not.toContain("schema_migrations");
  });
});

// ADR-0038 K14: the feature of the destinations chosen for one application (migration 0040).
describe("hp-update downgrade gate app-backup-targets", () => {
  const targets = () => ask(TARGETS_SQL);
  const stack = (id: string) =>
    pg.exec(
      `INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status)
         VALUES ('${id}','o','a','atpl_t','atv_t_1','${id}','stopped')`,
    );
  const choose = (stackId: string, targetId: string, priority: number) =>
    pg.exec(`INSERT INTO app_stack_backup_targets (stack_id, target_id, priority) VALUES ('${stackId}','${targetId}',${priority})`);

  it("the migrations query names 0040_app_stack_backup_targets.sql as recorded", async () => {
    const files = (await pg.query<{ filename: string }>(MIGRATIONS_SQL)).rows.map((r) => r.filename);
    expect(files).toContain("0040_app_stack_backup_targets.sql");
  });

  it("does not hold while no application has a choice of its own", async () => {
    await stack("stk_choice");
    expect(await targets()).toEqual([]);
  });

  it("holds while an application that exists has a choice, whatever the destination, and no longer once the choice is dropped", async () => {
    await choose("stk_choice", "t_local", 2);
    expect(await targets()).toEqual([["app-backup-targets"]]);
    await pg.exec("DELETE FROM app_stack_backup_targets WHERE stack_id = 'stk_choice'");
    expect(await targets()).toEqual([]);
  });

  it("holds for a choice whose destination is archived: an older release would still ignore it", async () => {
    await choose("stk_choice", "t_local", 1);
    await pg.exec("UPDATE backup_targets SET archived_at = now(), enabled = false, customer_selectable = false WHERE id = 't_local'");
    expect(await targets()).toEqual([["app-backup-targets"]]);
    await pg.exec("UPDATE backup_targets SET archived_at = NULL WHERE id = 't_local'");
  });

  it("does not hold for a choice left in a deleted application, which no night reads", async () => {
    await pg.exec("UPDATE app_stacks SET status = 'deleted', deleted_at = now() WHERE id = 'stk_choice'");
    expect(await targets()).toEqual([]);
  });

  it("holds while the last night of an application that exists was skipped for no_destination, also once its choice is dropped", async () => {
    // an older release does not know the reason: the page of the application would name it as undefined
    await stack("stk_skip");
    await pg.exec(
      `INSERT INTO app_stack_backup_schedules (stack_id, organization_id, enabled, last_run_on, last_skip)
         VALUES ('stk_skip','o',true,current_date,'no_destination')`,
    );
    expect(await targets()).toEqual([["app-backup-targets"]]);
    await pg.exec("UPDATE app_stack_backup_schedules SET last_skip = 'no_space' WHERE stack_id = 'stk_skip'");
    expect(await targets()).toEqual([]);
    await pg.exec("UPDATE app_stack_backup_schedules SET last_skip = 'no_destination' WHERE stack_id = 'stk_skip'");
    await pg.exec("UPDATE app_stacks SET status = 'deleted', deleted_at = now() WHERE id = 'stk_skip'");
    expect(await targets()).toEqual([]);
  });

  it("names the schema and never schema_migrations (the psql stub of features-gate.test.ts)", () => {
    expect(TARGETS_SQL).toContain("public.");
    expect(TARGETS_SQL).not.toContain("schema_migrations");
  });
});
