// Prepares a pre-migrated database template once per Vitest run instead of running initdb and all
// SQL migrations in every test.
// - When HP_TEST_POSTGRES_URL is set (e.g. CI postgres:18 tmpfs service): creates a pre-migrated
//   template database and configures worker-scoped pooled PostgreSQL test DBs.
// - Otherwise (default offline local dev): boots PGlite once, applies every SQL migration, dumps
//   the migrated data dir to a temp tarball, and configures worker-scoped pooled PGlite reuse.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

export interface ProvidedTestDbConfig {
  readonly mode: "pglite-pool" | "postgres-pool";
  readonly pgliteTemplatePath?: string;
  readonly adminUrl?: string;
  readonly templateDb?: string;
  readonly runId?: string;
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

async function captureBaseline(
  query: <T extends Record<string, unknown>>(sql: string) => Promise<{ rows: T[] }>,
  migrations: readonly string[],
): Promise<Omit<ProvidedTestDbConfig, "mode" | "pgliteTemplatePath" | "adminUrl" | "templateDb" | "runId">> {
  const metaRes = await query<{
    tbl_count: number;
    con_count: number;
    triggers: string[];
  }>(BASELINE_META_SQL);
  const meta = metaRes.rows[0]!;

  const nonEmpty = await query<{ name: string }>(NON_EMPTY_TABLES_SQL);
  const restoreParts: string[] = [];
  for (const { name } of nonEmpty.rows) {
    const qName = `public.${quoteIdent(name)}`;
    const rowsRes = await query<{ data: unknown }>(
      `SELECT jsonb_agg(to_jsonb(t)) AS data FROM ${qName} t`,
    );
    const data = rowsRes.rows[0]?.data;
    if (Array.isArray(data) && data.length > 0) {
      restoreParts.push(
        `INSERT INTO ${qName} SELECT * FROM jsonb_populate_recordset(NULL::${qName}, ${quoteLiteral(JSON.stringify(data))}::jsonb);`,
      );
    }
  }

  return {
    migrations,
    baselineTriggers: meta.triggers ?? [],
    baselineTableCount: meta.tbl_count,
    baselineConstraintCount: meta.con_count,
    restoreBaselineSql: restoreParts.join("\n"),
  };
}

function databaseUrlFor(adminUrl: string, dbName: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dbPkgJson = join(project.config.root, "packages/database/package.json");
  const require = createRequire(dbPkgJson);
  const migrations = loadMigrations(project.config.root);
  const migrationNames = migrations.map((m) => m.filename);

  const pgUrl = process.env["HP_TEST_POSTGRES_URL"]?.trim();
  if (pgUrl) {
    const pgMod = (await import(require.resolve("pg"))) as { default: typeof import("pg") };
    const { Client } = pgMod.default;
    const runId = randomBytes(4).toString("hex");
    const templateDb = `hp_tpl_${runId}`;

    const admin = new Client({ connectionString: pgUrl });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdent(templateDb)}`);
      // Every cloned test database inherits synchronous_commit = off (fast even without server -c flags).
      await admin.query(`ALTER DATABASE ${quoteIdent(templateDb)} SET synchronous_commit = off`);
    } finally {
      await admin.end();
    }

    const tplClient = new Client({ connectionString: databaseUrlFor(pgUrl, templateDb) });
    await tplClient.connect();
    let baseline: Awaited<ReturnType<typeof captureBaseline>>;
    try {
      await tplClient.query(CREATE_SCHEMA_MIGRATIONS_SQL);
      for (const m of migrations) {
        await tplClient.query("BEGIN");
        try {
          await tplClient.query(m.sql);
          await tplClient.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [m.filename]);
          await tplClient.query("COMMIT");
        } catch (err) {
          await tplClient.query("ROLLBACK");
          throw err;
        }
      }
      baseline = await captureBaseline(
        (sqlText) => tplClient.query(sqlText),
        migrationNames,
      );
    } finally {
      await tplClient.end();
    }

    project.provide("testDbConfig", {
      mode: "postgres-pool",
      adminUrl: pgUrl,
      templateDb,
      runId,
      ...baseline,
    });

    return async () => {
      const cleanup = new Client({ connectionString: pgUrl });
      await cleanup.connect();
      try {
        const dbs = await cleanup.query<{ datname: string }>(
          "SELECT datname FROM pg_database WHERE datname LIKE $1 OR datname = $2",
          [`hp_t_${runId}_%`, templateDb],
        );
        for (const { datname } of dbs.rows) {
          await cleanup
            .query(`DROP DATABASE IF EXISTS ${quoteIdent(datname)} WITH (FORCE)`)
            .catch(() => undefined);
        }
      } finally {
        await cleanup.end();
      }
    };
  }

  // Default offline path: pre-migrated PGlite tarball + per-worker PGlite reuse pool.
  const { PGlite } = (await import(require.resolve("@electric-sql/pglite"))) as typeof import("@electric-sql/pglite");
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
  const baseline = await captureBaseline(
    (sqlText) => pglite.query(sqlText),
    migrationNames,
  );
  const template = await pglite.dumpDataDir("none");
  await pglite.close();

  const dir = await mkdtemp(join(tmpdir(), "hp-pglite-template-"));
  const templatePath = join(dir, "template.tar");
  await writeFile(templatePath, Buffer.from(await template.arrayBuffer()));

  project.provide("testDbConfig", {
    mode: "pglite-pool",
    pgliteTemplatePath: templatePath,
    ...baseline,
  });

  return () => rm(dir, { recursive: true, force: true });
}
