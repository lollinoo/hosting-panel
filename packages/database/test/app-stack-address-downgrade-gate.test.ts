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

/** What the gate answers with one template version of that source stored: the version is immutable, so it is rolled back. */
async function answerWith(source: string): Promise<unknown[][]> {
  const rolledBack = new Error("rolled back");
  let answer: unknown[][] = [];
  await pg
    .transaction(async (tx) => {
      await tx.query(
        `INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
           VALUES ('atv_t_1', 'atpl_t', 1, $1, 2, '{}', $2)`,
        [source, "1".repeat(64)],
      );
      answer = (await tx.query(ADDRESS_SQL)).rows.map((row) => Object.values(row as object));
      throw rolledBack;
    })
    .catch((err: unknown) => {
      if (err !== rolledBack) throw err;
    });
  return answer;
}
const reading = (name: string, rest = "") => `services:\n  app:\n    environment:\n      - name: SITE\n        value: "\${${name}}${rest}"\n`;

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

  it("does not hold with no template version, nor with one whose source does not read the address", async () => {
    expect(await address()).toEqual([]);
    expect(await answerWith("x-hp-stack:\n  schemaVersion: 2\nservices:\n  app:\n    environment:\n      - name: SITE\n        value: plain\n")).toEqual([]);
    expect(await answerWith(reading("site_title"))).toEqual([]);
    expect(await address()).toEqual([]);
  });

  it("holds for a template version that reads the host, or the URL, whatever surrounds the value", async () => {
    expect(await answerWith(reading("HP_APP_HOST"))).toEqual([["app-address-values"]]);
    expect(await answerWith(reading("HP_APP_URL", "/login"))).toEqual([["app-address-values"]]);
  });

  it("names the schema and never schema_migrations (the psql stub of features-gate.test.ts)", () => {
    expect(ADDRESS_SQL).toContain("public.");
    expect(ADDRESS_SQL).not.toContain("schema_migrations");
    expect(ADDRESS_SQL).not.toMatch(/[$`]/);
  });
});
