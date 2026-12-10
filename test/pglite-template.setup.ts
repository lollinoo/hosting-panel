// Publishes test-only runtime hooks on globalThis for createDatabaseClient and password hashing:
// - PGLITE_TEMPLATE_KEY: lazily loaded pre-migrated PGlite tarball (only read when PGlite is used)
// - PGLITE_TEST_POOL_KEY: worker-scoped PGlite or PostgreSQL test database pool config
// - TEST_SCRYPT_N_KEY: fast scrypt cost N=256 for test fixtures (crypto unit tests clear it to test N=32768)
import { readFileSync } from "node:fs";
import { inject } from "vitest";

const TEMPLATE_KEY = Symbol.for("hosting-panel.pglite-template");
const POOL_KEY = Symbol.for("hosting-panel.pglite-test-pool");
const SCRYPT_N_KEY = Symbol.for("hosting-panel.test-scrypt-n");

const cfg = inject("testDbConfig");
const globals = globalThis as unknown as Record<symbol, unknown>;

if (cfg.pgliteTemplatePath) {
  const path = cfg.pgliteTemplatePath;
  let template: Blob | undefined;
  Object.defineProperty(globalThis, TEMPLATE_KEY, {
    configurable: true,
    get: () => (template ??= new Blob([readFileSync(path)])),
  });
}

globals[POOL_KEY] = {
  mode: cfg.mode,
  ...(cfg.adminUrl ? { adminUrl: cfg.adminUrl } : {}),
  ...(cfg.templateDb ? { templateDb: cfg.templateDb } : {}),
  ...(cfg.runId ? { runId: cfg.runId } : {}),
  migrations: cfg.migrations,
  baselineTriggers: cfg.baselineTriggers,
  baselineTableCount: cfg.baselineTableCount,
  baselineConstraintCount: cfg.baselineConstraintCount,
  restoreBaselineSql: cfg.restoreBaselineSql,
};

globals[SCRYPT_N_KEY] = 256;
