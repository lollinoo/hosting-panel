// Vitest config for local pre-push checks: spreads vitest.config.ts and replaces
// forceRerunTriggers with [] (mergeConfig would concatenate arrays and keep the base triggers)
// so editing a shared package or root config does not run all 717 test files locally on every push.
// Full regression across all 717 files runs in sharded CI (devflow-pr.yml) and via VERIFY_CMD.
import { defineConfig } from "vitest/config";
import baseConfig from "./vitest.config.js";

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    forceRerunTriggers: [],
  },
});
