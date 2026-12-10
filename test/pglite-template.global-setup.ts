// Boots one PGlite cluster, applies all SQL migrations once, captures baseline metadata and
// migration-seeded rows, and saves the pre-migrated data directory for the test workers.
// Workers reuse their PGlite instance across tests by resetting dirty tables + restoring baseline
// rows on close() (about 75 ms instead of ~1.45 s for initdb + 45 migrations).
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

export interface ProvidedTestDbConfig {
  readonly mode: "pglite-pool";
  readonly pgliteTemplatePath: string;
  readonly migrations: readonly string[];
  readonly baselineTriggers: readonly string[];
  readonly baselineTableCount: number;
  readonly baselineConstraintCount: number;
  readonly restoreBaselineSql: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    testDbConfig: ProvidedTestDbConfig;
  }
}

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const BASELINE_META_SQL = `
SELECT
  (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS tbl_count,
  (SELECT count(*)::int FROM pg_constraint WHERE connamespace = 'public'::regnamespace) AS con_count,
  COALESCE((
    SELECT array_agg(t.tgrelid::regclass::text || '.' || t.tgname)
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND n.nspname = 'public'
  ), ARRAY[]::text[]) AS triggers
`;

const NON_EMPTY_TABLES_SQL = `
SELECT c.relname AS name
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
  AND pg_relation_size(c.oid) > 0
ORDER BY c.relname
`;

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, "\"\"")}"`;
}

function quoteLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function loadMigrations(root: string): Array<{ filename: string; sql: string }> {
  const dir = join(root, "packages/database/migrations");
  const filenames = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
  return filenames.map((filename) => ({
    filename,
    sql: readFileSync(join(dir, filename), "utf8"),
  }));
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // The root package does not depend on PGlite: load the database package's own copy.
  const require = createRequire(join(project.config.root, "packages/database/package.json"));
  const { PGlite } = (await import(require.resolve("@electric-sql/pglite"))) as typeof import("@electric-sql/pglite");
  const migrations = loadMigrations(project.config.root);

  const pglite = new PGlite();
  await pglite.waitReady;
  await pglite.exec(CREATE_SCHEMA_MIGRATIONS_SQL);
  for (const m of migrations) {
    await pglite.exec("BEGIN");
    try {
      await pglite.exec(m.sql);
      await pglite.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [m.filename]);
      await pglite.exec("COMMIT");
    } catch (err) {
      await pglite.exec("ROLLBACK");
      throw err;
    }
  }

  const metaRes = await pglite.query<{
    tbl_count: number;
    con_count: number;
    triggers: string[];
  }>(BASELINE_META_SQL);
  const meta = metaRes.rows[0]!;

  const nonEmpty = await pglite.query<{ name: string }>(NON_EMPTY_TABLES_SQL);
  const restoreParts: string[] = [];
  for (const { name } of nonEmpty.rows) {
    const qName = `public.${quoteIdent(name)}`;
    const rowsRes = await pglite.query<{ data: unknown }>(
      `SELECT jsonb_agg(to_jsonb(t)) AS data FROM ${qName} t`,
    );
    const data = rowsRes.rows[0]?.data;
    if (Array.isArray(data) && data.length > 0) {
      restoreParts.push(
        `INSERT INTO ${qName} SELECT * FROM jsonb_populate_recordset(NULL::${qName}, ${quoteLiteral(JSON.stringify(data))}::jsonb);`,
      );
    }
  }

  const template = await pglite.dumpDataDir("none");
  await pglite.close();

  const dir = await mkdtemp(join(tmpdir(), "hp-pglite-template-"));
  const templatePath = join(dir, "template.tar");
  await writeFile(templatePath, Buffer.from(await template.arrayBuffer()));

  project.provide("testDbConfig", {
    mode: "pglite-pool",
    pgliteTemplatePath: templatePath,
    migrations: migrations.map((m) => m.filename),
    baselineTriggers: meta.triggers ?? [],
    baselineTableCount: meta.tbl_count,
    baselineConstraintCount: meta.con_count,
    restoreBaselineSql: restoreParts.join("\n"),
  });

  return () => rm(dir, { recursive: true, force: true });
}
