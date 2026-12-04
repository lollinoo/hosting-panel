import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "../src/index.js";

// ADR-0036 section 8.12: the hp-update downgrade gate of infra/linux/lib/common.sh for a template that reads the address of
// its application, its own SQL text run on the real schema. A release before this one refuses ${HP_APP_HOST} at compile.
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
const ADDRESS_SQL = only(/"(select 'app-address-values' where exists \([^"]*\))"/g);

let pg: PGlite;
const ask = async (sql: string) => (await pg.query(sql)).rows.map((row) => Object.values(row as object));
const address = () => ask(ADDRESS_SQL);

/**
 * What the gate answers with one template version of that stored spec (JSON text, decoded by Postgres as jsonb) stored:
 * the version is immutable, so it is rolled back. The source never names the address: the gate reads the spec alone.
 */
async function answerWith(compiled: string): Promise<unknown[][]> {
  const rolledBack = new Error("rolled back");
  let answer: unknown[][] = [];
  await pg
    .transaction(async (tx) => {
      await tx.query(
        `INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
           VALUES ('atv_t_1', 'atpl_t', 1, 'services: {}', 2, $1::jsonb, $2)`,
        [compiled, "1".repeat(64)],
      );
      answer = (await tx.query(ADDRESS_SQL)).rows.map((row) => Object.values(row as object));
      throw rolledBack;
    })
    .catch((err: unknown) => {
      if (err !== rolledBack) throw err;
    });
  return answer;
}
const withEnv = (...environment: object[]) => JSON.stringify({ services: [{ key: "app", environment }] });
const reading = (name: string, rest = "") => withEnv({ name: "SITE", value: `\${${name}}${rest}` });

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec("CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  for (const file of migrations) {
    await pg.exec(readFileSync(path.join(dir, file), "utf8"));
    await pg.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
  }
  await pg.exec("INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_t','tpl','Tpl','web')");
});
afterAll(async () => {
  await pg.close();
});

describe("hp-update downgrade gate app-address-values", () => {
  it("the migrations query names 0042_app_stack_primary_address.sql as recorded", async () => {
    const files = (await pg.query<{ filename: string }>(MIGRATIONS_SQL)).rows.map((r) => r.filename);
    expect(files).toContain("0042_app_stack_primary_address.sql");
  });

  it("does not hold with no template version, nor with one whose environment values do not read the address", async () => {
    expect(await address()).toEqual([]);
    expect(await answerWith(withEnv({ name: "SITE", value: "plain" }))).toEqual([]);
    expect(await answerWith(reading("site_title"))).toEqual([]);
    // the name outside an environment value (a label, a secret entry) is not a read of the address
    expect(await answerWith(JSON.stringify({ parameters: [{ key: "note", label: "HP_APP_URL" }], services: [{ key: "app", environment: [] }] }))).toEqual([]);
    expect(await answerWith(withEnv({ name: "SITE", secretParameter: "HP_APP_HOST" }))).toEqual([]);
    // a spec of another shape is read as reading nothing, and the query does not fail on it
    expect(await answerWith("{}")).toEqual([]);
    expect(await answerWith(JSON.stringify({ services: { app: { environment: [{ value: "${HP_APP_URL}" }] } } }))).toEqual([]);
    expect(await answerWith(JSON.stringify({ services: [{ key: "app", environment: [{ name: "SITE", value: 1 }] }, "app"] }))).toEqual([]);
    expect(await address()).toEqual([]);
  });

  it("holds for a template version that reads the host, or the URL, whatever surrounds the value", async () => {
    expect(await answerWith(reading("HP_APP_HOST"))).toEqual([["app-address-values"]]);
    expect(await answerWith(reading("HP_APP_URL", "/login"))).toEqual([["app-address-values"]]);
    expect(
      await answerWith(JSON.stringify({ services: [{ key: "db", environment: [] }, { key: "app", environment: [{ name: "A", value: "x" }, { name: "B", value: "${HP_APP_HOST}" }] }] })),
    ).toEqual([["app-address-values"]]);
  });

  it("holds for a name written with an escape in the template text: the stored spec holds it decoded", async () => {
    // JSON text whose value spells the name with a unicode escape; Postgres stores the decoded string
    expect(await answerWith('{"services":[{"key":"app","environment":[{"name":"SITE","value":"${\\u0048P_APP_URL}"}]}]}')).toEqual([
      ["app-address-values"],
    ]);
  });

  it("names the schema and never schema_migrations (the psql stub of features-gate.test.ts)", () => {
    expect(ADDRESS_SQL).toContain("public.");
    expect(ADDRESS_SQL).not.toContain("schema_migrations");
    expect(ADDRESS_SQL).not.toMatch(/[$`]/);
  });
});
