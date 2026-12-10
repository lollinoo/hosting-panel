import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import pg from "pg";
import * as schema from "./schema.js";

const { Pool } = pg;

export interface UnifiedPgQueryResult<TRow> {
  readonly rows: TRow[];
}

export interface UnifiedPgQueryResultHKT extends PgQueryResultHKT {
  readonly type: UnifiedPgQueryResult<this["row"]>;
}

export type DatabaseSchema = typeof schema;
export type DatabaseRelations = ExtractTablesWithRelations<DatabaseSchema>;

export type HostingPanelDatabase = PgDatabase<
  UnifiedPgQueryResultHKT,
  DatabaseSchema,
  DatabaseRelations
>;

export type HostingPanelTransaction = PgTransaction<
  UnifiedPgQueryResultHKT,
  DatabaseSchema,
  DatabaseRelations
>;

export type DatabaseExecutor = HostingPanelDatabase | HostingPanelTransaction;

export type DatabaseClientConfig =
  | {
      readonly mode: "pglite";
      readonly dataDir?: string;
    }
  | {
      readonly mode: "postgres";
      readonly connectionString: string;
      readonly maxConnections?: number;
    };

export interface DatabaseClient {
  readonly mode: "pglite" | "postgres";
  readonly db: HostingPanelDatabase;
  migrate(): Promise<string[]>;
  close(): Promise<void>;
}

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export function resolveMigrationsDirectory(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "migrations"),
    resolve(moduleDir, "../migrations"),
  ];

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "0001_phase1_docker_native.sql"))) {
      return candidate;
    }
  }

  throw new Error(
    `Unable to locate SQL migrations directory (searched: ${candidates.join(", ")})`,
  );
}

function loadMigrationFiles(): ReadonlyArray<{ readonly filename: string; readonly sql: string }> {
  const migrationsDir = resolveMigrationsDirectory();
  const filenames = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));

  if (filenames.length === 0) {
    throw new Error(`No .sql migration files found in ${migrationsDir}`);
  }

  return filenames.map((filename) => ({
    filename,
    sql: readFileSync(join(migrationsDir, filename), "utf8"),
  }));
}

/**
 * Tests only: the key under which the vitest setup publishes, on `globalThis`, a PGlite `dumpDataDir()`
 * tarball of a freshly initialised (or pre-migrated) cluster (`test/pglite-template.setup.ts`). An in-memory
 * client loads it instead of running initdb + migrations. Nothing sets it outside the tests.
 */
export const PGLITE_TEMPLATE_KEY = Symbol.for("hosting-panel.pglite-template");

/**
 * Tests only: optional worker-scoped database pool configuration published on `globalThis` by
 * `test/pglite-template.setup.ts`. Supports either reusing pre-migrated PGlite instances per worker
 * or cloning/reusing databases on a local/CI PostgreSQL test server. Nothing sets it outside tests.
 */
export const PGLITE_TEST_POOL_KEY = Symbol.for("hosting-panel.pglite-test-pool");

export interface PgliteTestPoolConfig {
  readonly mode: "pglite-pool" | "postgres-pool";
  readonly adminUrl?: string;
  readonly templateDb?: string;
  readonly runId?: string;
  readonly migrations: readonly string[];
  readonly baselineTriggers: readonly string[];
  readonly baselineTableCount: number;
  readonly baselineConstraintCount: number;
  readonly restoreBaselineSql: string;
}

function pgliteTemplate(): Blob | undefined {
  const template = (globalThis as unknown as Record<symbol, unknown>)[PGLITE_TEMPLATE_KEY];
  return template instanceof Blob ? template : undefined;
}

function pgliteTestPoolConfig(): PgliteTestPoolConfig | undefined {
  const cfg = (globalThis as unknown as Record<symbol, unknown>)[PGLITE_TEST_POOL_KEY];
  if (cfg && typeof cfg === "object" && ("mode" in cfg)) {
    const mode = (cfg as { mode?: unknown }).mode;
    if (mode === "pglite-pool" || mode === "postgres-pool") {
      return cfg as PgliteTestPoolConfig;
    }
  }
  return undefined;
}

const PG_TEMPLATE_ADVISORY_LOCK_ID = 728391042;
const RESET_DIRTY_TABLES_SQL = `
DO $$
DECLARE
  dirty text;
BEGIN
  SELECT string_agg(format('%I.%I', 'public', c.relname), ', ')
  INTO dirty
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
    AND pg_relation_size(c.oid) > 0;
  IF dirty IS NOT NULL THEN
    EXECUTE 'TRUNCATE TABLE ' || dirty || ' RESTART IDENTITY CASCADE';
  END IF;
END $$;
`;

const CHECK_BASELINE_META_SQL = `
SELECT
  (SELECT count(*)::int FROM schema_migrations) AS mig_count,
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

interface BaselineMetaRow {
  mig_count: number;
  tbl_count: number;
  con_count: number;
  triggers: string[];
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, "\"\"")}"`;
}

async function resetPooledDatabase(
  execSql: (sqlText: string) => Promise<unknown>,
  queryMeta: () => Promise<BaselineMetaRow>,
  poolCfg: PgliteTestPoolConfig,
): Promise<boolean> {
  try {
    // Clear any dangling open transaction left by a failing test.
    try {
      await execSql("ROLLBACK");
    } catch {
      // Not in a transaction.
    }

    const meta = await queryMeta();
    if (
      meta.mig_count !== poolCfg.migrations.length ||
      meta.tbl_count !== poolCfg.baselineTableCount ||
      meta.con_count !== poolCfg.baselineConstraintCount
    ) {
      return false;
    }

    const baselineTriggers = new Set(poolCfg.baselineTriggers);
    for (const entry of meta.triggers ?? []) {
      if (baselineTriggers.has(entry)) continue;
      const dot = entry.indexOf(".");
      if (dot === -1) return false;
      const tbl = entry.slice(0, dot).replace(/^public\./, "").replace(/^"|"$/g, "");
      const tg = entry.slice(dot + 1);
      await execSql(`DROP TRIGGER IF EXISTS ${quoteIdent(tg)} ON public.${quoteIdent(tbl)}`);
    }

    await execSql(RESET_DIRTY_TABLES_SQL);
    if (poolCfg.restoreBaselineSql.length > 0) {
      await execSql(poolCfg.restoreBaselineSql);
    }
    return true;
  } catch {
    return false;
  }
}

// Worker-scoped pools for fast test reuse.
const freePglites: PGlite[] = [];
const freePgPools: Array<{ dbName: string; pool: pg.Pool }> = [];
let pgAdminPool: { url: string; pool: pg.Pool } | undefined;
let pgDbSeq = 0;

function getPgAdminPool(adminUrl: string): pg.Pool {
  if (pgAdminPool && pgAdminPool.url === adminUrl) {
    return pgAdminPool.pool;
  }
  const pool = new Pool({
    connectionString: adminUrl,
    max: 2,
    allowExitOnIdle: true,
  });
  pool.on("error", () => {});
  pgAdminPool = { url: adminUrl, pool };
  return pool;
}

function databaseUrlFor(adminUrl: string, dbName: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function acquireFreshPgPool(
  poolCfg: PgliteTestPoolConfig,
): Promise<{ dbName: string; pool: pg.Pool }> {
  const adminUrl = poolCfg.adminUrl!;
  const templateDb = poolCfg.templateDb!;
  const runId = poolCfg.runId ?? "test";
  pgDbSeq += 1;
  const suffix = randomBytes(3).toString("hex");
  const dbName = `hp_t_${runId}_${process.pid}_${pgDbSeq}_${suffix}`;
  const adminPool = getPgAdminPool(adminUrl);
  const client = await adminPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [PG_TEMPLATE_ADVISORY_LOCK_ID]);
    try {
      await client.query(
        `CREATE DATABASE ${quoteIdent(dbName)} TEMPLATE ${quoteIdent(templateDb)}`,
      );
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [PG_TEMPLATE_ADVISORY_LOCK_ID]);
    }
  } finally {
    client.release();
  }

  const pool = new Pool({
    connectionString: databaseUrlFor(adminUrl, dbName),
    max: 4,
    allowExitOnIdle: true,
  });
  pool.on("error", () => {});
  return { dbName, pool };
}

async function dropPgDatabase(adminUrl: string, dbName: string): Promise<void> {
  try {
    const adminPool = getPgAdminPool(adminUrl);
    await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE)`);
  } catch {
    // Best-effort cleanup; globalSetup teardown drops any remaining hp_t_<runId>_* DBs.
  }
}

/**
 * Class name intentionally includes "Pool" so drizzle-orm/node-postgres recognizes it as a Pool
 * (`Object.getPrototypeOf(client).constructor.name.includes("Pool")`) and uses `.connect()` for
 * transactions.
 */
class LazyTestPgPool {
  constructor(private readonly getPool: () => Promise<pg.Pool>) {}

  async query(queryTextOrConfig: unknown, values?: unknown): Promise<unknown> {
    const pool = await this.getPool();
    return values === undefined
      ? (pool as unknown as { query(q: unknown): Promise<unknown> }).query(queryTextOrConfig)
      : (pool as unknown as { query(q: unknown, v: unknown): Promise<unknown> }).query(
          queryTextOrConfig,
          values,
        );
  }

  async connect(): Promise<pg.PoolClient> {
    const pool = await this.getPool();
    return pool.connect();
  }
}

function createPooledPostgresTestClient(poolCfg: PgliteTestPoolConfig): DatabaseClient {
  const existing = freePgPools.pop();
  const readyEntry = existing ? Promise.resolve(existing) : acquireFreshPgPool(poolCfg);
  const lazyPool = new LazyTestPgPool(async () => (await readyEntry).pool);
  const db = drizzleNodePg(lazyPool as unknown as pg.Pool, {
    schema,
  }) as unknown as HostingPanelDatabase;
  let isClosed = false;

  return {
    mode: "pglite",
    db,
    async migrate(): Promise<string[]> {
      const { pool } = await readyEntry;
      const migrations = loadMigrationFiles();
      const client = await pool.connect();
      try {
        await client.query(CREATE_SCHEMA_MIGRATIONS_SQL);
        const appliedRes = await client.query<{ filename: string }>(
          "SELECT filename FROM schema_migrations ORDER BY filename ASC",
        );
        const alreadyApplied = new Set(appliedRes.rows.map((row) => row.filename));
        if (alreadyApplied.size === migrations.length) {
          let allMatch = true;
          for (const migration of migrations) {
            if (!alreadyApplied.has(migration.filename)) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            return migrations.map((migration) => migration.filename);
          }
        }

        for (const migration of migrations) {
          if (alreadyApplied.has(migration.filename)) {
            continue;
          }
          await client.query("BEGIN");
          try {
            await client.query(migration.sql);
            await client.query(
              "INSERT INTO schema_migrations (filename) VALUES ($1)",
              [migration.filename],
            );
            await client.query("COMMIT");
            alreadyApplied.add(migration.filename);
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        }
      } finally {
        client.release();
      }
      return migrations.map((migration) => migration.filename);
    },
    async close(): Promise<void> {
      if (isClosed) {
        return;
      }
      isClosed = true;
      const entry = await readyEntry;
      let reusable = false;
      const client = await entry.pool.connect().catch(() => null);
      if (client) {
        try {
          reusable = await resetPooledDatabase(
            (sqlText) => client.query(sqlText),
            async () => (await client.query<BaselineMetaRow>(CHECK_BASELINE_META_SQL)).rows[0]!,
            poolCfg,
          );
        } finally {
          client.release();
        }
      }
      if (reusable) {
        freePgPools.push(entry);
      } else {
        await entry.pool.end().catch(() => undefined);
        if (poolCfg.adminUrl) {
          await dropPgDatabase(poolCfg.adminUrl, entry.dbName);
        }
      }
    },
  };
}

function createPglite(dataDir: string | undefined): PGlite {
  if (dataDir) return new PGlite(dataDir);
  const template = pgliteTemplate();
  return template ? new PGlite({ loadDataDir: template }) : new PGlite();
}

export function createDatabaseClient(config: DatabaseClientConfig): DatabaseClient {
  if (config.mode === "pglite") {
    const poolCfg = config.dataDir ? undefined : pgliteTestPoolConfig();
    if (poolCfg?.mode === "postgres-pool" && poolCfg.adminUrl && poolCfg.templateDb) {
      return createPooledPostgresTestClient(poolCfg);
    }

    const fromPool = poolCfg?.mode === "pglite-pool" ? freePglites.pop() : undefined;
    const pglite = fromPool ?? createPglite(config.dataDir);
    const db = drizzlePglite(pglite, { schema }) as unknown as HostingPanelDatabase;
    let isClosed = false;

    return {
      mode: "pglite",
      db,
      async migrate(): Promise<string[]> {
        await pglite.waitReady;
        await pglite.exec(CREATE_SCHEMA_MIGRATIONS_SQL);

        const appliedRes = await pglite.query<{ filename: string }>(
          "SELECT filename FROM schema_migrations ORDER BY filename ASC",
        );
        const alreadyApplied = new Set(appliedRes.rows.map((row) => row.filename));

        const migrations = loadMigrationFiles();
        for (const migration of migrations) {
          if (alreadyApplied.has(migration.filename)) {
            continue;
          }

          await pglite.exec("BEGIN");
          try {
            await pglite.exec(migration.sql);
            await pglite.query(
              "INSERT INTO schema_migrations (filename) VALUES ($1)",
              [migration.filename],
            );
            await pglite.exec("COMMIT");
            alreadyApplied.add(migration.filename);
          } catch (error) {
            await pglite.exec("ROLLBACK");
            throw error;
          }
        }

        return migrations.map((migration) => migration.filename);
      },
      async close(): Promise<void> {
        if (isClosed) {
          return;
        }
        isClosed = true;
        await pglite.waitReady;
        if (pglite.closed) {
          return;
        }
        if (poolCfg?.mode === "pglite-pool") {
          const reusable = await resetPooledDatabase(
            (sqlText) => pglite.exec(sqlText),
            async () => (await pglite.query<BaselineMetaRow>(CHECK_BASELINE_META_SQL)).rows[0]!,
            poolCfg,
          );
          if (reusable) {
            freePglites.push(pglite);
            return;
          }
        }
        await pglite.close();
      },
    };
  }

  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.maxConnections ?? 10,
  });
  const db = drizzleNodePg(pool, { schema }) as unknown as HostingPanelDatabase;
  let isClosed = false;

  return {
    mode: "postgres",
    db,
    async migrate(): Promise<string[]> {
      const migrations = loadMigrationFiles();
      const client = await pool.connect();
      try {
        await client.query(CREATE_SCHEMA_MIGRATIONS_SQL);
        const appliedRes = await client.query<{ filename: string }>(
          "SELECT filename FROM schema_migrations ORDER BY filename ASC",
        );
        const alreadyApplied = new Set(appliedRes.rows.map((row) => row.filename));

        for (const migration of migrations) {
          if (alreadyApplied.has(migration.filename)) {
            continue;
          }

          await client.query("BEGIN");
          try {
            await client.query(migration.sql);
            await client.query(
              "INSERT INTO schema_migrations (filename) VALUES ($1)",
              [migration.filename],
            );
            await client.query("COMMIT");
            alreadyApplied.add(migration.filename);
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        }
      } finally {
        client.release();
      }
      return migrations.map((migration) => migration.filename);
    },
    async close(): Promise<void> {
      if (isClosed) {
        return;
      }
      isClosed = true;
      await pool.end();
    },
  };
}
