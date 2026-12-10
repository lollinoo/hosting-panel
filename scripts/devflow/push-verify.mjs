#!/usr/bin/env node
// Fast incremental verification for .githooks/pre-push (PUSH_VERIFY_CMD in .devflow/config).
// Runs only the build, lint, typecheck and targeted tests needed for files changed since origin/main,
// keeping local pushes in the tens-of-seconds range while CI (devflow-pr.yml) runs the full suite.
import { execFileSync, spawnSync } from "node:child_process";
import console from "node:console";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const LINT_EXTENSIONS = /\.(?:ts|tsx|js|mjs|cjs)$/;
const IGNORED_PATH_PREFIXES = [
  "docs/",
  ".agents/",
  ".github/",
  ".githooks/",
  ".devflow/",
  ".superpowers/",
];
const IGNORED_ROOT_FILES = new Set([
  "README.md",
  "CHANGELOG.md",
  "AGENTS.md",
  "CLAUDE.md",
  "HARNESS.md",
  "DESIGN.md",
  ".gitignore",
  ".editorconfig",
]);
const ROOT_GLOBAL_TRIGGERS = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "eslint.config.mjs",
  "vitest.config.ts",
  "vitest.push.config.ts",
]);

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function resolveBaseRef() {
  for (const ref of ["origin/main", "main"]) {
    try {
      git("rev-parse", "--verify", "--quiet", ref);
      return git("merge-base", ref, "HEAD");
    } catch {
      // try next ref
    }
  }
  try {
    return git("rev-parse", "--verify", "--quiet", "HEAD~1");
  } catch {
    return null;
  }
}

function collectChangedFiles(baseSha) {
  const files = new Set();
  if (baseSha) {
    const committed = git("-c", "core.quotepath=off", "diff", "--name-only", `${baseSha}...HEAD`);
    for (const f of committed.split("\n")) {
      if (f.trim()) files.add(f.trim());
    }
  }
  const working = git("-c", "core.quotepath=off", "diff", "--name-only", "HEAD");
  for (const f of working.split("\n")) {
    if (f.trim()) files.add(f.trim());
  }
  return [...files].sort();
}

function discoverWorkspaces() {
  const workspaces = [];
  for (const group of ["packages", "apps"]) {
    const absGroup = join(root, group);
    if (!existsSync(absGroup)) continue;
    for (const entry of readdirSync(absGroup, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relDir = posix.join(group, entry.name);
      const pkgPath = join(absGroup, entry.name, "package.json");
      if (!existsSync(pkgPath)) continue;
      const manifest = JSON.parse(readFileSync(pkgPath, "utf8"));
      const deps = new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]);
      workspaces.push({ name: manifest.name ?? relDir, relDir, deps });
    }
  }
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  for (const w of workspaces) {
    w.internalDeps = [...w.deps].filter((d) => d !== w.name && byName.has(d));
    w.dependents = [];
  }
  for (const w of workspaces) {
    for (const dep of w.internalDeps) {
      byName.get(dep).dependents.push(w.name);
    }
  }
  return { workspaces, byName };
}

function isNonCodeOnly(file) {
  if (IGNORED_ROOT_FILES.has(file)) return true;
  if (file.endsWith(".md")) return true;
  return IGNORED_PATH_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (res.error) {
    console.error(res.error);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function main() {
  const t0 = performance.now();
  const baseSha = resolveBaseRef();
  const changedFiles = collectChangedFiles(baseSha);

  if (changedFiles.length === 0) {
    console.log("push-verify: no changed files since base, skipping.");
    return;
  }

  const runtimeOrTestFiles = changedFiles.filter((f) => !isNonCodeOnly(f));
  if (runtimeOrTestFiles.length === 0) {
    console.log("push-verify: only docs/CI/workflow files changed, skipping build/lint/typecheck/test.");
    return;
  }

  const { workspaces, byName } = discoverWorkspaces();
  const directlyTouched = new Set();
  let globalChange = false;
  let webConfigChanged = false;
  let infraChanged = false;
  const changedTestFiles = [];

  for (const file of runtimeOrTestFiles) {
    if (ROOT_GLOBAL_TRIGGERS.has(file)) {
      globalChange = true;
    }
    if (file === "apps/web/next.config.mjs") {
      webConfigChanged = true;
    }
    if (file.startsWith("infra/")) {
      infraChanged = true;
    }
    if (file.endsWith(".test.ts") && existsSync(join(root, file))) {
      changedTestFiles.push(file);
    }
    for (const w of workspaces) {
      if (file.startsWith(`${w.relDir}/`)) {
        directlyTouched.add(w.name);
        break;
      }
    }
  }

  // Transitive dependents of touched workspaces.
  const affected = new Set(globalChange ? workspaces.map((w) => w.name) : directlyTouched);
  const queue = [...affected];
  while (queue.length > 0) {
    const name = queue.shift();
    for (const depOf of byName.get(name)?.dependents ?? []) {
      if (!affected.has(depOf)) {
        affected.add(depOf);
        queue.push(depOf);
      }
    }
  }

  // Build affected workspaces + any internal dependency whose dist/ is missing.
  // Skip @hosting-panel/web (next build) on local push unless next.config.mjs changed;
  // typecheck + eslint + unit tests still verify apps/web locally and CI runs full next build.
  const buildSet = new Set();
  const ensureBuilt = (name) => {
    const w = byName.get(name);
    if (!w) return;
    for (const dep of w.internalDeps) {
      const depWs = byName.get(dep);
      if (affected.has(dep) || !existsSync(join(root, depWs.relDir, "dist"))) {
        if (!buildSet.has(dep)) {
          buildSet.add(dep);
          ensureBuilt(dep);
        }
      }
    }
  };
  for (const name of affected) {
    if (name === "@hosting-panel/web" && !webConfigChanged) {
      ensureBuilt(name);
      continue;
    }
    buildSet.add(name);
    ensureBuilt(name);
  }
  if (infraChanged) {
    // infra tests import built contracts and docker-executor constants.
    for (const req of ["@hosting-panel/contracts", "@hosting-panel/docker-executor"]) {
      if (byName.has(req) && !existsSync(join(root, byName.get(req).relDir, "dist"))) {
        buildSet.add(req);
        ensureBuilt(req);
      }
    }
  }

  if (buildSet.size > 0) {
    console.log(`\npush-verify: build (${buildSet.size} workspace(s))`);
    run(process.execPath, [
      "packages/config/scripts/run-workspaces.mjs",
      "build",
      "--only",
      [...buildSet].join(","),
    ]);
  }

  // Lint only changed JS/TS files that still exist and are not ignored.
  const lintFiles = runtimeOrTestFiles.filter(
    (f) =>
      LINT_EXTENSIONS.test(f) &&
      existsSync(join(root, f)) &&
      !f.includes("/dist/") &&
      !f.includes("/.next/") &&
      !f.startsWith("dist-release/"),
  );
  if (lintFiles.length > 0) {
    console.log(`\npush-verify: lint (${lintFiles.length} changed file(s))`);
    run(join(root, "node_modules/.bin/eslint"), [
      "--cache",
      "--concurrency",
      "auto",
      "--no-warn-ignored",
      ...lintFiles,
    ]);
  }

  // Typecheck affected workspaces (incremental + parallel).
  if (affected.size > 0) {
    console.log(`\npush-verify: typecheck (${affected.size} workspace(s))`);
    run(process.execPath, [
      "packages/config/scripts/run-workspaces.mjs",
      "typecheck",
      "--only",
      [...affected].join(","),
    ]);
  }

  // Targeted tests:
  // 1. Always run directly modified *.test.ts files and infra tests when infra/ scripts changed.
  // 2. Run `vitest related` on changed src/ files (instead of `--changed`), so touching setupFiles,
  //    vitest config, or package.json never blows up to all 717 test files locally. Heavy transitive
  //    apps/api integration/QA tests are excluded unless directly modified (CI runs all 717 files
  //    in balanced Postgres-18 shards on every PR).
  const vitestBin = join(root, "node_modules/.bin/vitest");
  const explicitTargets = new Set(changedTestFiles);
  if (infraChanged) {
    for (const f of runtimeOrTestFiles) {
      if (f.startsWith("infra/release/")) explicitTargets.add("infra/release");
      if (f.startsWith("infra/linux/")) explicitTargets.add("infra/linux");
    }
  }

  if (explicitTargets.size > 0) {
    console.log(`\npush-verify: targeted tests (${[...explicitTargets].join(", ")})`);
    run(vitestBin, ["run", "--config", "vitest.push.config.ts", "--passWithNoTests", ...explicitTargets]);
  }

  const changedSrcFiles = runtimeOrTestFiles.filter(
    (f) =>
      /^(?:apps|packages)\/[^/]+\/src\//.test(f) &&
      LINT_EXTENSIONS.test(f) &&
      existsSync(join(root, f)),
  );
  if (changedSrcFiles.length > 0) {
    const excludeArgs = [
      "--exclude",
      "apps/api/test/**/*.integration.test.ts",
      "--exclude",
      "apps/api/test/**/*.qa.test.ts",
      "--exclude",
      "packages/database/test/hcp004-*.test.ts",
      "--exclude",
      "packages/database/test/rollback-compat.test.ts",
    ];
    for (const target of explicitTargets) {
      excludeArgs.push("--exclude", target.endsWith(".test.ts") ? target : `${target}/**`);
    }
    console.log(`\npush-verify: related tests for ${changedSrcFiles.length} changed source file(s)`);
    run(vitestBin, [
      "related",
      ...changedSrcFiles,
      "--run",
      "--config",
      "vitest.push.config.ts",
      "--passWithNoTests",
      ...excludeArgs,
    ]);
  }

  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(`\npush-verify: OK in ${elapsed}s`);
}

main();
