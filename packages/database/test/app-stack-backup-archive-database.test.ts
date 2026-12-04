import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// The tar archive of a backup of an application (ADR-0038 K13, migration 0039): five nullable columns, nothing else.
// Additive: the previous release never names them and keeps writing backups without them.
const dir = resolveMigrationsDirectory();
const M0039 = "0039_app_stack_backup_archive.sql";
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const read = (file: string) => readFileSync(path.join(dir, file), "utf8");
const HASH = `'${"a".repeat(64)}'`;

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
    VALUES ('stk_a','o','a','atpl_a','atv_a1','Stack A');
  INSERT INTO backup_targets (id, kind, name) VALUES ('bkt_one','local','Local');`;

const backup = (id: string) =>
  `INSERT INTO app_stack_backups (id, stack_id, organization_id, kind, status, operation_id, volume_keys)
     VALUES ('${id}','stk_a','o','manual','succeeded','op_${id}','["data"]')`;

let pg: PGlite;
const rows = async <T = Record<string, unknown>>(query: string): Promise<T[]> => (await pg.query<T>(query)).rows;
const columns = () =>
  rows("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name");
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
    if (file >= M0039) break;
    await pg.exec(read(file));
  }
  await pg.exec(SEED);
  await pg.exec(backup("sbak_old"));
}, 120_000);

afterAll(async () => {
  await pg.close();
});

describe("0039 the archive of a backup of an application", () => {
  it("is in the set and adds five columns to one table and nothing else", async () => {
    // Later migrations (0040 onwards) follow it; this test applies only the ones before it, then 0039 alone.
    expect(files).toContain(M0039);
    const before = await columns();
    await pg.exec(read(M0039));
    const after = await columns();
    const names = (list: typeof after) => new Set(list.map((c) => `${String(c.table_name)}.${String(c.column_name)}`));
    const added = [...names(after)].filter((c) => !names(before).has(c)).sort();
    expect(added).toEqual([
      "app_stack_backups.archive_operation_id",
      "app_stack_backups.archive_problem",
      "app_stack_backups.archive_ready_until",
      "app_stack_backups.archive_status",
      "app_stack_backups.archive_target_id",
    ]);
    // Every added column may be NULL and has no default: a row the previous release writes needs none of them.
    for (const column of after.filter((c) => added.includes(`${String(c.table_name)}.${String(c.column_name)}`))) {
      expect(column).toMatchObject({ is_nullable: "YES", column_default: null });
    }
    // No pre-existing column changed.
    expect(after.filter((c) => names(before).has(`${String(c.table_name)}.${String(c.column_name)}`))).toEqual(before);
  });

  it("runs again unchanged and keeps every backup, with no archive", async () => {
    const before = await columns();
    await pg.exec(read(M0039));
    expect(await columns()).toEqual(before);
    expect(
      await rows(
        "SELECT id, archive_operation_id, archive_status, archive_problem, archive_ready_until, archive_target_id FROM app_stack_backups",
      ),
    ).toEqual([
      { id: "sbak_old", archive_operation_id: null, archive_status: null, archive_problem: null, archive_ready_until: null, archive_target_id: null },
    ]);
  });

  it("takes the previous release's backup insert, which names none of the columns", async () => {
    expect(await refused(backup("sbak_rolled_back"))).toBeNull();
  });

  it("keeps the state of the archive to the three values the sites use, and the destination to a real one", async () => {
    for (const status of ["preparing", "ready", "failed"]) {
      expect(await refused(`UPDATE app_stack_backups SET archive_status = '${status}' WHERE id = 'sbak_old'`), status).toBeNull();
    }
    expect(await refused("UPDATE app_stack_backups SET archive_status = 'done' WHERE id = 'sbak_old'")).toMatch(/archive_status/);
    expect(await refused("UPDATE app_stack_backups SET archive_target_id = 'bkt_missing' WHERE id = 'sbak_old'")).toMatch(/foreign key/);
  });

  it("forgets the destination of the archive when the destination goes, and keeps the backup", async () => {
    await pg.exec("UPDATE app_stack_backups SET archive_target_id = 'bkt_one', archive_status = 'ready' WHERE id = 'sbak_old'");
    await pg.exec("DELETE FROM backup_targets WHERE id = 'bkt_one'");
    expect(await rows("SELECT id, archive_status, archive_target_id FROM app_stack_backups WHERE id = 'sbak_old'")).toEqual([
      { id: "sbak_old", archive_status: "ready", archive_target_id: null },
    ]);
  });
});
