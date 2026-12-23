import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import pg from "pg";
import * as schema from "./schema.js";

const { Pool } = pg;

interface LeaseGuard {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly run: AbortController;
}

const queryGuard = new AsyncLocalStorage<LeaseGuard>();

/** Fence a job even when it uses a previously captured database handle. */
export function withDatabaseGuard<T>(guard: LeaseGuard, work: () => T): T {
  return queryGuard.run(guard, work);
}

interface LeaseConnection {
  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>;
}

// Lock only at commit so heartbeats and takeovers can proceed during long transactions.
async function fenceCommit(client: LeaseConnection, guard: LeaseGuard, explicit = false): Promise<void> {
  // Read-only branding snapshots cannot take row locks or commit writes.
  const readOnly = explicit && (await client.query("SHOW transaction_read_only", [])).rows
    .some((row) => (row as { transaction_read_only: string }).transaction_read_only === "on");
  const { rows } = await client.query(
    `SELECT 1 FROM control_plane_leases
      WHERE lease_key = $1 AND holder_id = $2 AND fencing_token = $3
        AND expires_at > clock_timestamp()${readOnly ? "" : " FOR SHARE"}`,
    [guard.leaseKey, guard.holderId, guard.fencingToken],
  );
  if (!rows.length) guard.run.abort();
  if (guard.run.signal.aborted) throw new Error("Control plane lease lost");
}

// Drizzle sends standalone statements through the pool and explicit transactions through connect().
function guardedPool(pool: pg.Pool): pg.Pool {
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect") return async () => {
        const client = await target.connect();
        const guard = queryGuard.getStore();
        if (!guard) return client;
        return new Proxy(client, {
          get(connection, prop) {
            if (prop === "query") return async (query: pg.QueryConfig, values: unknown[]) => {
              if (query.text.toLowerCase() === "commit") await fenceCommit(connection, guard, true);
              return connection.query(query, values);
            };
            return Reflect.get(connection, prop);
          },
        });
      };
      if (key === "query") return async (query: pg.QueryConfig, values: unknown[]) => {
        const guard = queryGuard.getStore();
        if (!guard) return target.query(query, values);
        const client = await target.connect();
        try {
          await client.query("BEGIN");
          const result = await client.query(query, values);
          await fenceCommit(client, guard);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      };
      return Reflect.get(target, key);
    },
  });
}

function guardedPglite(client: PGlite): PGlite {
  const transaction = async <T>(work: (tx: Transaction) => Promise<T>) => {
    const guard = queryGuard.getStore();
    if (!guard) return client.transaction(work);
    return client.transaction(async (tx) => {
      const result = await work(tx);
      await fenceCommit(tx, guard, true);
      return result;
    });
  };
  return new Proxy(client, {
    get(target, key) {
      if (key === "transaction") return queryGuard.getStore() ? transaction : target.transaction.bind(target);
      if (key === "query") {
        if (!queryGuard.getStore()) return target.query.bind(target);
        return (...args: Parameters<PGlite["query"]>) => transaction((tx) => tx.query(...args));
      }
      return Reflect.get(target, key);
    },
  });
}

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
 * tarball of a pre-migrated cluster (`test/pglite-template.setup.ts`). An in-memory client loads it
 * instead of running initdb + migrations. Nothing sets it outside the tests.
 */
export const PGLITE_TEMPLATE_KEY = Symbol.for("hosting-panel.pglite-template");

/**
 * Tests only: optional worker-scoped PGlite reuse pool configuration published on `globalThis` by
 * `test/pglite-template.setup.ts`. Reuses pre-migrated PGlite instances per worker by resetting dirty
 * tables, dropping extra test triggers, and restoring migration-seeded baseline rows on `close()`.
 * Nothing sets it outside tests.
 */
export const PGLITE_TEST_POOL_KEY = Symbol.for("hosting-panel.pglite-test-pool");

export interface PgliteTestPoolConfig {
  readonly mode: "pglite-pool";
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
  if (cfg && typeof cfg === "object" && (cfg as { mode?: unknown }).mode === "pglite-pool") {
    return cfg as PgliteTestPoolConfig;
  }
  return undefined;
}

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

async function resetPooledPglite(
  pglite: PGlite,
  poolCfg: PgliteTestPoolConfig,
): Promise<boolean> {
  try {
    // Clear any dangling open transaction left by a failing test.
    try {
      await pglite.exec("ROLLBACK");
    } catch {
      // Not in a transaction.
    }

    const meta = (await pglite.query<BaselineMetaRow>(CHECK_BASELINE_META_SQL)).rows[0]!;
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
      await pglite.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(tg)} ON public.${quoteIdent(tbl)}`);
    }

    await pglite.exec(RESET_DIRTY_TABLES_SQL);
    if (poolCfg.restoreBaselineSql.length > 0) {
      await pglite.exec(poolCfg.restoreBaselineSql);
    }
    return true;
  } catch {
    return false;
  }
}

// Worker-scoped pool of clean, pre-migrated PGlite instances for fast test reuse.
const freePglites: PGlite[] = [];

function createPglite(dataDir: string | undefined): PGlite {
  if (dataDir) return new PGlite(dataDir);
  const template = pgliteTemplate();
  return template ? new PGlite({ loadDataDir: template }) : new PGlite();
}

export function createDatabaseClient(config: DatabaseClientConfig): DatabaseClient {
  if (config.mode === "pglite") {
    const poolCfg = config.dataDir ? undefined : pgliteTestPoolConfig();
    const fromPool = poolCfg ? freePglites.pop() : undefined;
    const pglite = fromPool ?? createPglite(config.dataDir);
    const db = drizzlePglite(guardedPglite(pglite), { schema }) as unknown as HostingPanelDatabase;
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
        if (poolCfg) {
          const reusable = await resetPooledPglite(pglite, poolCfg);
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
  const db = drizzleNodePg(guardedPool(pool), { schema }) as unknown as HostingPanelDatabase;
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
