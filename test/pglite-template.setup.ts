// Publishes test-only runtime hooks on globalThis for createDatabaseClient and password hashing:
// - PGLITE_TEMPLATE_KEY: lazily loaded pre-migrated PGlite tarball (read only by files using a DB)
// - PGLITE_TEST_POOL_KEY: worker-scoped PGlite reuse pool config
// - TEST_SCRYPT_N_KEY: fast scrypt cost N=256 for test fixtures (crypto unit tests clear it to test N=32768)
import { readFileSync } from "node:fs";
import { inject } from "vitest";

const TEMPLATE_KEY = Symbol.for("hosting-panel.pglite-template");
const POOL_KEY = Symbol.for("hosting-panel.pglite-test-pool");
const SCRYPT_N_KEY = Symbol.for("hosting-panel.test-scrypt-n");

const cfg = inject("testDbConfig");
const globals = globalThis as unknown as Record<symbol, unknown>;

let template: Blob | undefined;
Object.defineProperty(globalThis, TEMPLATE_KEY, {
  configurable: true,
  get: () => (template ??= new Blob([readFileSync(cfg.pgliteTemplatePath)])),
});

globals[POOL_KEY] = {
  mode: cfg.mode,
  migrations: cfg.migrations,
  baselineTriggers: cfg.baselineTriggers,
  baselineTableCount: cfg.baselineTableCount,
  baselineConstraintCount: cfg.baselineConstraintCount,
  restoreBaselineSql: cfg.restoreBaselineSql,
};

globals[SCRYPT_N_KEY] = 256;
