import { spawn } from "node:child_process";
import console from "node:console";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REL_DIR_PATTERN = /^(packages|apps)\/[a-zA-Z0-9._-]+$/;
const SCRIPT_NAME_PATTERN = /^[a-zA-Z0-9:_-]+$/;
const WORKSPACE_ROOT_DIRS = ["packages", "apps"];

function discoverWorkspacePackages(workspaceRoot) {
  const discovered = [];

  for (const groupDir of WORKSPACE_ROOT_DIRS) {
    const absGroupDir = join(workspaceRoot, groupDir);
    if (!existsSync(absGroupDir)) {
      continue;
    }

    const entries = readdirSync(absGroupDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const relDir = posix.join(groupDir, entry.name);
      const manifestPath = join(absGroupDir, entry.name, "package.json");
      if (!existsSync(manifestPath)) {
        continue;
      }

      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const dependencyNames = new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]);

      discovered.push({
        name: manifest.name ?? relDir,
        relDir,
        scripts: manifest.scripts ?? {},
        dependencyNames,
      });
    }
  }

  return sortPackagesTopologically(discovered);
}

function sortPackagesTopologically(packages) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const state = new Map();
  const ordered = [];

  function visit(pkg) {
    const current = state.get(pkg.name);
    if (current === "visited") {
      return;
    }
    if (current === "visiting") {
      throw new Error(`Circular workspace dependency detected involving ${pkg.name}`);
    }

    state.set(pkg.name, "visiting");
    const internalDeps = [...pkg.dependencyNames]
      .filter((depName) => depName !== pkg.name && byName.has(depName))
      .sort((a, b) => a.localeCompare(b));

    for (const depName of internalDeps) {
      visit(byName.get(depName));
    }

    state.set(pkg.name, "visited");
    ordered.push({ ...pkg, internalDeps });
  }

  for (const pkg of packages) {
    visit(pkg);
  }

  return ordered;
}

function parseArgs(argv) {
  const scriptName = argv[0];
  const excludes = new Set();
  const only = new Set();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--exclude" && argv[i + 1]) {
      excludes.add(argv[++i]);
    } else if (arg === "--only" && argv[i + 1]) {
      for (const item of argv[++i].split(",")) {
        if (item.trim()) only.add(item.trim());
      }
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return { scriptName, excludes, only };
}

function runPackageScript(workspaceRoot, pkg, scriptName) {
  if (scriptName === "build") {
    // Guard against stale incremental buildinfo when dist/ was removed.
    const distDir = join(workspaceRoot, pkg.relDir, "dist");
    const buildInfo = join(workspaceRoot, pkg.relDir, "tsconfig.build.tsbuildinfo");
    if (existsSync(buildInfo) && !existsSync(distDir)) {
      rmSync(buildInfo, { force: true });
    }
  }

  const startedAt = performance.now();
  return new Promise((resolvePromise) => {
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/s", "/c", `corepack pnpm -C ${pkg.relDir} run ${scriptName}`], {
            cwd: workspaceRoot,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn("pnpm", ["-C", pkg.relDir, "run", scriptName], {
            cwd: workspaceRoot,
            stdio: ["ignore", "pipe", "pipe"],
          });

    const chunks = [];
    child.stdout?.on("data", (d) => chunks.push(d));
    child.stderr?.on("data", (d) => chunks.push(d));

    child.on("error", (err) => {
      resolvePromise({
        pkg,
        status: 1,
        durationMs: performance.now() - startedAt,
        output: Buffer.concat(chunks).toString("utf8"),
        error: err,
      });
    });

    child.on("close", (code) => {
      resolvePromise({
        pkg,
        status: code ?? 1,
        durationMs: performance.now() - startedAt,
        output: Buffer.concat(chunks).toString("utf8"),
        error: null,
      });
    });
  });
}

async function main() {
  const { scriptName, excludes, only } = parseArgs(process.argv.slice(2));
  if (!scriptName || !SCRIPT_NAME_PATTERN.test(scriptName)) {
    console.error(
      "Usage: node packages/config/scripts/run-workspaces.mjs <script-name> [--exclude <pkg>] [--only <pkg1,pkg2>]",
    );
    process.exit(1);
  }

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const workspaceRoot = resolve(currentDir, "../../..");
  const allPackages = discoverWorkspacePackages(workspaceRoot);

  const selected = allPackages.filter((pkg) => {
    if (typeof pkg.scripts[scriptName] !== "string") return false;
    if (!REL_DIR_PATTERN.test(pkg.relDir)) {
      throw new Error(`Unsafe workspace directory path: ${pkg.relDir}`);
    }
    if (excludes.has(pkg.name) || excludes.has(pkg.relDir)) return false;
    if (only.size > 0 && !only.has(pkg.name) && !only.has(pkg.relDir)) return false;
    return true;
  });

  if (selected.length === 0) {
    return;
  }

  const selectedNames = new Set(selected.map((p) => p.name));
  // typecheck reads already-built dist declarations, so all selected packages can run concurrently.
  const enforceDeps = scriptName !== "typecheck";
  const pendingDeps = new Map(
    selected.map((pkg) => [
      pkg.name,
      new Set(enforceDeps ? pkg.internalDeps.filter((d) => selectedNames.has(d)) : []),
    ]),
  );

  const maxConcurrency = Math.max(2, Math.min(availableParallelism(), 4));
  const remaining = new Map(selected.map((p) => [p.name, p]));
  const inFlight = new Set();
  let failed = false;
  let exitCode = 0;

  const t0 = performance.now();

  await new Promise((done) => {
    function launchReady() {
      if (failed && inFlight.size === 0) {
        done();
        return;
      }
      if (!failed && remaining.size === 0 && inFlight.size === 0) {
        done();
        return;
      }

      if (failed) return;

      for (const [name, pkg] of remaining) {
        if (inFlight.size >= maxConcurrency) break;
        if (pendingDeps.get(name).size > 0) continue;

        remaining.delete(name);
        inFlight.add(name);
        runPackageScript(workspaceRoot, pkg, scriptName).then((res) => {
          inFlight.delete(name);
          const secs = (res.durationMs / 1000).toFixed(1);
          if (res.error || res.status !== 0) {
            failed = true;
            exitCode = res.status || 1;
            console.error(`\n✗ ${pkg.name} (${pkg.relDir}) :: ${scriptName} (${secs}s)`);
            if (res.output) process.stderr.write(res.output);
            if (res.error) console.error(res.error);
          } else {
            console.log(`✓ ${pkg.name} (${pkg.relDir}) :: ${scriptName} (${secs}s)`);
            for (const deps of pendingDeps.values()) {
              deps.delete(name);
            }
          }
          launchReady();
        });
      }
    }

    launchReady();
  });

  const totalSecs = ((performance.now() - t0) / 1000).toFixed(1);
  if (failed) {
    process.exit(exitCode);
  }
  console.log(`\nCompleted ${selected.length} workspace(s) :: ${scriptName} in ${totalSecs}s`);
}

await main();
