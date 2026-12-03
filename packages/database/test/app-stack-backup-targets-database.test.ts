import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// The destinations chosen for one application (ADR-0038 K13, migration 0040, issue #62). Additive: a table nobody of the
// previous release names, and a wider check on the skip of a night. The previous release keeps running on the new schema.
const dir = resolveMigrationsDirectory();
const M0040 = "0040_app_stack_backup_targets.sql";
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const read = (file: string) => readFileSync(path.join(dir, file), "utf8");
const HASH = `'${"a".repeat(64)}'`;

// A server holds one local destination, so the others are S3 ones (the columns its checks ask for).
const s3 = (id: string, prefix: string) =>
  `INSERT INTO backup_targets (id, kind, name, config_json, s3_location_key, s3_secret_ciphertext_base64, s3_secret_iv_base64, s3_secret_auth_tag_base64, s3_secret_key_version)
    VALUES ('${id}', 's3', '${id}', '{"endpoint":"https://s3.example","region":"eu-1","bucket":"b","prefix":"${prefix}","accessKeyId":"k"}',
      hp_s3_location_key('https://s3.example', 'b', '${prefix}'), 'c', 'i', 't', 'v1');`;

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
    VALUES ('stk_a','o','a','atpl_a','atv_a1','Stack A'),('stk_b','o','a','atpl_a','atv_a1','Stack B');
  INSERT INTO backup_targets (id, kind, name) VALUES ('bkt_one','local','One');
  ${s3("bkt_two", "two")}
  ${s3("bkt_three", "three")}
  INSERT INTO app_stack_backup_schedules (stack_id, organization_id, enabled, last_run_on, last_skip) VALUES ('stk_a','o',TRUE,'2026-12-02','no_space');`;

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
const choose = (stack: string, target: string, priority: number) =>
  `INSERT INTO app_stack_backup_targets (stack_id, target_id, priority) VALUES ('${stack}','${target}',${String(priority)})`;
const skip = (reason: string) => `UPDATE app_stack_backup_schedules SET last_skip = '${reason}' WHERE stack_id = 'stk_a'`;

beforeAll(async () => {
  pg = new PGlite();
  for (const file of files) {
    if (file >= M0040) break;
    await pg.exec(read(file));
  }
  await pg.exec(SEED);
}, 120_000);

afterAll(async () => {
  await pg.close();
});

describe("0040 the destinations of one application", () => {
  it("before it, the previous release has no table for them and no skip for a night without a destination", async () => {
    expect(await rows("SELECT to_regclass('public.app_stack_backup_targets') AS reg")).toEqual([{ reg: null }]);
    expect(await refused(skip("no_destination"))).toMatch(/last_skip/);
  });

  it("runs again unchanged", async () => {
    await pg.exec(read(M0040));
    const columns = "SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name";
    const constraints = "SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid IN ('app_stack_backup_targets'::regclass, 'app_stack_backup_schedules'::regclass) ORDER BY conname";
    const before = [await rows(columns), await rows(constraints)];
    await pg.exec(read(M0040));
    expect([await rows(columns), await rows(constraints)]).toEqual(before);
  });

  it("holds at most two destinations of an application, in two places, each once", async () => {
    expect(await rows("SELECT to_regclass('public.app_stack_backup_targets') AS reg")).toEqual([{ reg: "app_stack_backup_targets" }]);
    expect(await refused(choose("stk_a", "bkt_one", 3))).toMatch(/priority/);
    expect(await refused(choose("stk_a", "bkt_one", 0))).toMatch(/priority/);
    expect(await refused(choose("stk_a", "bkt_one", 1))).toBeNull();
    expect(await refused(choose("stk_a", "bkt_one", 2))).toMatch(/duplicate key|pkey/);
    expect(await refused(choose("stk_a", "bkt_two", 1))).toMatch(/uq_app_stack_backup_targets_priority/);
    expect(await refused(choose("stk_a", "bkt_two", 2))).toBeNull();
    expect(await refused(choose("stk_a", "bkt_three", 2))).toMatch(/uq_app_stack_backup_targets_priority/);
    expect(await refused(choose("stk_b", "bkt_missing", 1))).toMatch(/foreign key/);
    expect(await refused(choose("stk_missing", "bkt_three", 1))).toMatch(/foreign key/);
    // The same destination may serve another application.
    expect(await refused(choose("stk_b", "bkt_one", 1))).toBeNull();
  });

  it("the previous release, which never names the table, runs on the new schema; a chosen destination is not deleted under it", async () => {
    expect(await refused("UPDATE backup_targets SET name = 'Renamed', enabled = FALSE WHERE id = 'bkt_one'")).toBeNull();
    expect(await refused("UPDATE backup_targets SET enabled = TRUE WHERE id = 'bkt_one'")).toBeNull();
    expect(await refused("UPDATE backup_targets SET archived_at = NOW(), enabled = FALSE WHERE id = 'bkt_one'")).toBeNull();
    expect(await refused("UPDATE backup_targets SET archived_at = NULL, enabled = TRUE WHERE id = 'bkt_one'")).toBeNull();
    expect(await refused("DELETE FROM backup_targets WHERE id = 'bkt_one'")).toMatch(/app_stack_backup_targets/);
    expect(await refused("DELETE FROM backup_targets WHERE id = 'bkt_three'")).toBeNull();
    expect(await rows("SELECT stack_id, target_id, priority FROM app_stack_backup_targets ORDER BY stack_id, priority")).toEqual([
      { stack_id: "stk_a", target_id: "bkt_one", priority: 1 },
      { stack_id: "stk_a", target_id: "bkt_two", priority: 2 },
      { stack_id: "stk_b", target_id: "bkt_one", priority: 1 },
    ]);
  });

  it("the skip of a night may now be a night without a destination, from the same closed list as before", async () => {
    for (const reason of ["operation_in_progress", "degraded", "failed", "unknown", "no_data", "no_space", "not_ready", "queue_failed", "no_destination"]) {
      expect(await refused(skip(reason)), reason).toBeNull();
    }
    expect(await refused(skip("a path"))).toMatch(/last_skip/);
    // A skip still belongs to a night.
    expect(await refused("UPDATE app_stack_backup_schedules SET last_run_on = NULL, last_skip = 'no_destination' WHERE stack_id = 'stk_a'")).toMatch(/ck_app_stack_backup_schedules_skip/);
  });

  it("the choice goes with its application", async () => {
    await pg.exec("DELETE FROM app_stack_backup_schedules WHERE stack_id = 'stk_b'");
    await pg.exec("DELETE FROM app_stacks WHERE id = 'stk_b'");
    expect(await rows("SELECT stack_id FROM app_stack_backup_targets GROUP BY stack_id")).toEqual([{ stack_id: "stk_a" }]);
  });
});
