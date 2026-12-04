import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// ADR-0036 §2.12: the hp-update downgrade gate `app-health-exec` of infra/linux/lib/common.sh, its own SQL text run on the
// real schema. A release before the health check by a command refuses the template version that holds one and cannot read
// the plan of a revision that carries one, although it lists `app-format-v2`.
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
const PREDICATE_SQL = only(/"(select 'app-health-exec' where exists \([^"]*\))"/g);

const HASH = "a".repeat(64);
const SEED = `
  INSERT INTO platform_installations (id, name) VALUES ('pi','pi');
  INSERT INTO hosts (id, platform_installation_id, name, hostname, ipv4_address, total_cpu_milli, total_memory_bytes, total_storage_bytes)
    VALUES ('h','pi','h','h.example','192.0.2.1',1000,'1','1');
  INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('o','pi','o','o');
  INSERT INTO host_allocations (id, host_id, organization_id) VALUES ('a','h','o');
  INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_t','tpl','Tpl','web');
  INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
    VALUES ('atv_t_1','atpl_t',1,'x',2,'{}','${HASH}');`;

const exec = { kind: "exec", command: ["/bin/true"], intervalSeconds: 30, timeoutSeconds: 5 };
const http = { kind: "http", port: 80, path: "/", intervalSeconds: 30, timeoutSeconds: 5 };
const tcp = { kind: "tcp", port: 80, intervalSeconds: 30, timeoutSeconds: 5 };

let pg: PGlite;
const names = async (sql: string) => (await pg.query(sql)).rows.map((r) => Object.values(r as object)[0]);
const gate = () => names(PREDICATE_SQL);
let versionNumber = 1;
const version = async (id: string, compiled: unknown) => {
  versionNumber += 1;
  await pg.query(
    `INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
       VALUES ($1,'atpl_t',$2,'x',2,$3::jsonb,$4)`,
    [id, versionNumber, JSON.stringify(compiled), String(versionNumber).padStart(64, "0")],
  );
};
const stack = (id: string) =>
  pg.exec(`INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status)
    VALUES ('${id}','o','a','atpl_t','atv_t_1','${id}','running')`);
const revision = (id: string, stackId: string, number: number, plan: unknown) =>
  pg.query(
    `INSERT INTO app_stack_revisions (id, stack_id, organization_id, revision_number, template_version_id, plan, plan_hash, component_count, cpu_milli, memory_bytes)
       VALUES ($1,$2,'o',$3,'atv_t_1',$4::jsonb,$5,1,100,1048576)`,
    [id, stackId, number, JSON.stringify(plan), HASH],
  );
const remove = (id: string) => pg.exec(`UPDATE app_stacks SET status = 'deleted', deleted_at = now() WHERE id = '${id}'`);
const services = (...checks: unknown[]) => ({ services: checks.map((healthcheck, i) => ({ key: `svc${i}`, healthcheck })) });
const components = (...checks: unknown[]) => ({ schemaVersion: 2, components: checks.map((healthcheck, i) => ({ key: `svc${i}`, healthcheck })) });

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

describe("hp-update downgrade gate app-health-exec", () => {
  it("the migrations query names 0025_app_stacks.sql, the one the gate is keyed on, as recorded", async () => {
    const files = (await pg.query<{ filename: string }>(MIGRATIONS_SQL)).rows.map((r) => r.filename);
    expect(files).toContain("0025_app_stacks.sql");
  });

  it("does not hold while no version and no revision has a check by a command, whatever the other checks", async () => {
    expect(await gate()).toEqual([]);
    await version("atv_plain", services(tcp, http, null));
    await stack("stk_plain");
    await revision("srev_plain_1", "stk_plain", 1, components(tcp, http, null));
    expect(await gate()).toEqual([]);
  });

  it("does not read the word exec anywhere but in the kind of a health check, and does not fail on another shape", async () => {
    // a command that is called exec, a task and an environment value; versions without services or with a text for them
    await version("atv_word", {
      services: [{ key: "web", command: ["exec"], environment: [{ name: "kind", value: "exec" }], healthcheck: http }],
      tasks: [{ name: "t", healthcheck: exec }],
    });
    await version("atv_none", {});
    await version("atv_text", { services: "exec" });
    await version("atv_nulls", { services: [null, 1, { healthcheck: null }, { healthcheck: "exec" }] });
    expect(await gate()).toEqual([]);
  });

  it("holds for a revision of a stack that is not deleted whose plan has a check by a command, in any component", async () => {
    await stack("stk_live");
    await revision("srev_live_1", "stk_live", 1, components(http, null));
    expect(await gate()).toEqual([]);
    await revision("srev_live_2", "stk_live", 2, components(http, exec));
    expect(await gate()).toEqual(["app-health-exec"]);
  });

  it("does not hold for such a revision once its stack is deleted", async () => {
    await remove("stk_live");
    expect(await gate()).toEqual([]);
  });

  // The versions come last: a template version is immutable and never deleted, so once one holds a check by a command
  // the gate holds for good (the way back is --allow-feature-loss).
  it("holds for a template version with a check by a command, whichever service holds it and whatever uses it", async () => {
    await remove("stk_plain");
    expect(await gate()).toEqual([]);
    await version("atv_exec", services(tcp, null, exec));
    // no stack uses the version, and the stacks there are deleted
    expect(await gate()).toEqual(["app-health-exec"]);
  });

  it("answers one row however many versions and revisions match", async () => {
    await stack("stk_two");
    await revision("srev_two_1", "stk_two", 1, components(exec, exec));
    await version("atv_a", services(exec, exec));
    expect(await gate()).toEqual(["app-health-exec"]);
  });

  it("names the schema and never schema_migrations, and has no double quote (it travels inside a shell string)", () => {
    expect(PREDICATE_SQL).toContain("public.app_template_versions");
    expect(PREDICATE_SQL).toContain("public.app_stack_revisions");
    expect(PREDICATE_SQL).toContain("public.app_stacks");
    expect(PREDICATE_SQL).not.toContain("schema_migrations");
    expect(PREDICATE_SQL).not.toContain('"');
    expect(PREDICATE_SQL).not.toMatch(/[$`]/);
  });
});
