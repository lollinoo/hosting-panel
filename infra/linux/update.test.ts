import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM helper without type declarations
import { writeReleaseTree } from "./test-release-tree.mjs";
// @ts-expect-error -- plain ESM script without type declarations
import { releaseImages } from "../release/build-release.mjs";
import * as contracts from "../../packages/contracts/src/index.js";
import { DEFAULT_TRAEFIK_IMAGE } from "../../apps/docker-executor/src/traefik-config.js";

const SCRIPT = resolve(__dirname, "update.sh");
const hasHost = existsSync("/sys/fs/cgroup/cgroup.controllers") && spawnSync("bash", ["-c", "command -v docker"]).status === 0;
const RESTART = "restart hp-host-agent hp-docker-executor hp-api hp-web";
const dirs: string[] = [];
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "hp-update-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function sh(cmd: string) {
  const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
}
/** hosting-panel-<v>-linux-x64.tar.gz (+ .sha256) in a fresh dir; `content` is the version inside. */
function makeArchive(version: string, content = version, marker = "", features?: string, node?: string) {
  const d = tmp();
  mkdirSync(join(d, "src", `hosting-panel-${content}`), { recursive: true });
  writeFileSync(join(d, "src", `hosting-panel-${content}`, "VERSION"), `${content}\n`);
  if (marker) {
    const file = join(d, "src", `hosting-panel-${content}`, marker);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
  }
  if (features !== undefined || node !== undefined) {
    const meta = { version: content, features: features ?? "", ...(node === undefined ? {} : { node }) };
    writeFileSync(join(d, "src", `hosting-panel-${content}`, "RELEASE.json"), `${JSON.stringify(meta, null, 2)}\n`);
  }
  const name = `hosting-panel-${version}-linux-x64.tar.gz`;
  sh(`cd "${d}" && tar -czf "${name}" -C src "hosting-panel-${content}" && sha256sum "${name}" > "${name}.sha256"`);
  return join(d, name);
}

/** Root with releases/<v> for each version, current -> releases/<current>, and logging stubs. */
function fixture(current: string, others: string[] = [], healthFailsFor = "", opts: { features?: string; featuresCmd?: string } = {}) {
  const d = tmp();
  const root = join(d, "root");
  for (const v of [current, ...others]) {
    mkdirSync(join(root, "releases", v), { recursive: true });
    writeFileSync(join(root, "releases", v, "VERSION"), `${v}\n`);
  }
  symlinkSync(`releases/${current}`, join(root, "current"));
  const log = join(d, "systemctl.log");
  writeFileSync(log, "");
  const stub = (name: string, body: string) => {
    writeFileSync(join(d, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    return join(d, name);
  };
  if (opts.features !== undefined) writeFileSync(join(root, "releases", current, "RELEASE.json"), `${JSON.stringify({ version: current, features: opts.features }, null, 2)}\n`);
  const env: Record<string, string> = {
    HP_ROOT: root,
    HP_SYSTEMCTL: stub("systemctl", `echo "$*" >> "${log}"`),
    HP_BOOTSTRAP_CMD: stub("bootstrap", `echo "bootstrap $1" >> "${join(d, "bootstrap.log")}"`),
    // Fails when current points at healthFailsFor ("*" = always).
    HP_HEALTH_CMD: stub(
      "health",
      `v="$(basename "$(readlink "${root}/current")")"; [[ "${healthFailsFor}" != "*" && "$v" != "${healthFailsFor}" ]]`
    )
  };
  if (opts.featuresCmd !== undefined) env.HP_FEATURES_CMD = stub("features", `touch "${join(d, "features.asked")}"\n${opts.featuresCmd}`);
  return { root, log, env, d };
}
function update(args: string[], env: Record<string, string>) {
  const r = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const cur = (root: string) => readlinkSync(join(root, "current"));
const restarts = (log: string) => readFileSync(log, "utf8").split("\n").filter((l) => l === RESTART).length;

describe("hp-update with a private release", () => {
  function privateRelease() {
    const f = fixture("0.28.0");
    const archive = makeArchive("0.29.0");
    const mock = join(f.d, "github.mjs");
    writeFileSync(join(f.d, "release.token"), "test_read_only\n", { mode: 0o600 });
    writeFileSync(mock, `
      import { readFileSync } from "node:fs";
      const base = "https://api.github.com/repos/lollinoo/hosting-panel/releases/";
      const name = "hosting-panel-0.29.0-linux-x64.tar.gz";
      const signed = "https://release-assets.githubusercontent.com/download?sig=private";
      globalThis.fetch = async (url, init) => {
        const headers = new Headers(init?.headers);
        if (String(url) === (process.env.TEST_REDIRECT || signed) && !headers.has("authorization")) return new Response(readFileSync("${archive}"));
        if (headers.get("authorization") !== "Bearer test_read_only") return new Response(null, {status:404});
        if (String(url) === base + (process.env.TEST_TAG || "latest")) return Response.json({
          tag_name: "v0.29.0", assets: [{name:"other",id:9},{name:name+".sha256",id:2},{name,id:1}]
        });
        if (headers.get("accept") !== "application/octet-stream") throw Error();
        if (String(url) === base + "assets/1") return Response.redirect(process.env.TEST_REDIRECT || signed, 302);
        if (String(url) === base + "assets/2") return new Response(readFileSync("${archive}.sha256"));
        throw Error();
      };
    `);
    // Keep an old or broken updater from reaching the real repository.
    writeFileSync(join(f.d, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
    Object.assign(f.env, { HP_STATE_DIR: f.d, HP_NODE_LINK: process.execPath, NODE_OPTIONS: `--import=${mock}`, PATH: `${f.d}:${process.env.PATH}` });
    return f;
  }

  it("uses the private release and both matching assets for the panel job and explicit version", () => {
    for (const pinned of [false, true]) {
      const f = privateRelease();
      if (pinned) f.env.TEST_TAG = "tags/v0.29.0";
      const result = update(pinned ? ["--version", "0.29.0"] : [], f.env);
      expect(result.code, result.err).toBe(0);
      expect(result.out + result.err).not.toMatch(/test_read_only|sig=private/);
      expect(cur(f.root)).toBe("releases/0.29.0");
    }
  });

  it("refuses an untrusted redirect and leaves the current release in place", () => {
    const f = privateRelease();
    const result = update([], { ...f.env, TEST_REDIRECT: "https://untrusted.example/?sig=private" });
    expect(result.code).toBe(1);
    expect(result.out + result.err).not.toMatch(/test_read_only|sig=private/);
    expect(cur(f.root)).toBe("releases/0.28.0");
    expect(restarts(f.log)).toBe(0);
  });

  it("rejects a mismatched tag and keeps offline upgrades independent of private access", () => {
    const f = privateRelease();
    const env = { ...f.env, TEST_TAG: "tags/v0.28.1" };
    expect(update(["--version", "0.28.1"], env).code).toBe(1);
    expect(cur(f.root)).toBe("releases/0.28.0");
    writeFileSync(join(f.d, "release.token"), "invalid\ncredential");
    expect(update(["--archive", makeArchive("0.29.0")], env).code).toBe(0);
    expect(cur(f.root)).toBe("releases/0.29.0");
  });
});

describe("update.sh downgrade gate (features in use)", () => {
  const BOTH = "manual-tls backup-targets";
  const gated = (featuresCmd: string, features = BOTH) => fixture("0.2.0", [], "", { features, featuresCmd });
  const old = () => makeArchive("0.1.0", "0.1.0", "", "");
  // A release below 0.10.0 never counts as knowing the stacks (issue #169): these go back to 0.10.0, which does.
  const gatedSince = (featuresCmd: string, features: string) => fixture("0.11.0", [], "", { features, featuresCmd });
  const asked = (f: { d: string }) => existsSync(join(f.d, "features.asked"));

  it("refuses a downgrade that drops a feature in use (exit 8) and installs nothing", () => {
    const f = gated("echo manual-tls");
    const r = update(["--archive", old(), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toContain("manual-tls");
    expect(r.err).not.toContain("backup-targets");
    expect(r.err).toContain("--allow-feature-loss");
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
    expect(existsSync(join(f.root, "releases/0.1.0"))).toBe(false);
  });

  it("refuses a downgrade while an application stack exists (exit 8), naming only that feature", () => {
    const f = gated("echo app-stacks", "manual-tls backup-targets site-templates app-stacks");
    const r = update(["--archive", old(), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["app-stacks", "--allow-feature-loss", "application stacks"]) expect(r.err).toContain(t);
    for (const t of ["manual-tls", "backup-targets", "site-templates"]) expect(r.err).not.toContain(t);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("refuses a downgrade to a release that knows the stacks but not their extended format (exit 8), naming only that feature", () => {
    const known = "manual-tls backup-targets site-templates app-stacks";
    const f = gatedSince("printf 'app-stacks\\napp-format-v2\\n'", `${known} app-format-v2`);
    const r = update(["--archive", makeArchive("0.10.0", "0.10.0", "", known), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["0.10.0 does not know app-format-v2, which", "--allow-feature-loss", "extended application format"]) expect(r.err).toContain(t);
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks"]) expect(r.err).not.toContain(t);
    expect(cur(f.root)).toBe("releases/0.11.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("stacks of the first format only do not block a downgrade to a release that knows the stacks", () => {
    const known = "manual-tls backup-targets site-templates app-stacks";
    const f = gatedSince("echo app-stacks", `${known} app-format-v2`);
    const r = update(["--archive", makeArchive("0.10.0", "0.10.0", "", known), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(asked(f)).toBe(true);
    expect(cur(f.root)).toBe("releases/0.10.0");
  });

  describe("a release below 0.10.0 lists app-stacks but has the applications switched off (issue #169)", () => {
    const CURRENT = "manual-tls backup-targets site-templates app-stacks app-format-v2";
    // What every 0.9 release lists in its RELEASE.json.
    const NINE = "manual-tls backup-targets site-templates app-stacks";
    const from = (featuresCmd: string, features = CURRENT) => fixture("0.16.0", [], "", { features, featuresCmd });
    const nine = () => makeArchive("0.9.3", "0.9.3", "", NINE);

    it("refuses it while a stack exists (exit 8), naming app-stacks, and installs nothing", () => {
      const f = from("echo app-stacks");
      const r = update(["--archive", nine(), "--allow-downgrade"], f.env);
      expect(r.code, r.err).toBe(8);
      for (const t of ["0.9.3 does not know app-stacks, which this panel uses", "--allow-feature-loss", "delete the application stacks"]) {
        expect(r.err).toContain(t);
      }
      expect(r.err).toContain("below 0.10.0");
      expect(cur(f.root)).toBe("releases/0.16.0");
      expect(readFileSync(f.log, "utf8")).toBe("");
      expect(existsSync(join(f.root, "releases/0.9.3"))).toBe(false);
    });

    it("--allow-feature-loss installs it anyway, with the warning", () => {
      const f = from("echo app-stacks");
      const r = update(["--archive", nine(), "--allow-downgrade", "--allow-feature-loss"], f.env);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain("app-stacks stays unreachable");
      expect(cur(f.root)).toBe("releases/0.9.3");
    });

    it("is allowed when no stack exists", () => {
      const f = from("true");
      const r = update(["--archive", nine(), "--allow-downgrade"], f.env);
      expect(r.code, r.err).toBe(0);
      expect(asked(f)).toBe(true);
      expect(cur(f.root)).toBe("releases/0.9.3");
    });

    it("fails closed when the database cannot be asked", () => {
      const f = from("exit 1");
      const r = update(["--archive", nine(), "--allow-downgrade"], f.env);
      expect(r.code, r.err).toBe(8);
      expect(r.err).toContain("Cannot tell");
      expect(cur(f.root)).toBe("releases/0.16.0");
    });

    it("0.10.0, which lists app-stacks, is not held back by a stack", () => {
      const f = from("echo app-stacks");
      const r = update(["--archive", makeArchive("0.10.0", "0.10.0", "", CURRENT), "--allow-downgrade"], f.env);
      expect(r.code, r.err).toBe(0);
      expect(asked(f)).toBe(false);
      expect(cur(f.root)).toBe("releases/0.10.0");
    });

    it("changes nothing when the current release does not list app-stacks", () => {
      const f = from("echo app-stacks", "manual-tls backup-targets site-templates");
      const r = update(["--archive", nine(), "--allow-downgrade"], f.env);
      expect(r.code, r.err).toBe(0);
      expect(asked(f)).toBe(false);
      expect(cur(f.root)).toBe("releases/0.9.3");
    });
  });

  it("refuses a downgrade while an application address has routing options (exit 8), naming only that feature", () => {
    const all = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options";
    const f = gated("echo app-routing-options", all);
    // The target knows application stacks and their extended format, not the options of their addresses.
    const older = makeArchive("0.1.0", "0.1.0", "", "manual-tls backup-targets site-templates app-stacks app-format-v2");
    const r = update(["--archive", older, "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["app-routing-options", "--allow-feature-loss", "password-protected address"]) expect(r.err).toContain(t);
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2"]) expect(r.err).not.toContain(t);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("refuses a downgrade while an application backup exists (exit 8), naming only that feature", () => {
    const known = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options";
    const f = gated("echo app-stack-backups", `${known} app-stack-backups`);
    // the target knows everything but the backups of applications
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["0.1.0 does not know app-stack-backups,", "--allow-feature-loss", "backups of applications", "retention period"]) {
      expect(r.err).toContain(t);
    }
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2", "app-routing-options"]) {
      expect(r.err).not.toContain(t);
    }
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
    expect(existsSync(join(f.root, "releases/0.1.0"))).toBe(false);
  });

  it("a target that knows the backups of applications is not held back by them", () => {
    const all = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups";
    const f = gatedSince("echo app-stack-backups", all);
    const r = update(["--archive", makeArchive("0.10.0", "0.10.0", "", all), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.10.0");
    expect(asked(f)).toBe(false);
  });

  it("refuses a downgrade while a database is connected to an application (exit 8), naming only that feature", () => {
    const ALL = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links";
    const f = gated("echo app-stack-links", ALL);
    // The target knows application stacks, their extended format, the options of their addresses and their backups, not their links.
    const target = makeArchive("0.1.0", "0.1.0", "", "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups");
    const r = update(["--archive", target, "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["app-stack-links", "--allow-feature-loss", "disconnect the databases from the applications that use them and delete the database applications (MariaDB, PostgreSQL and Valkey; their data volumes are kept)"]) expect(r.err).toContain(t);
    expect(r.err).not.toMatch(/does not know (?!app-stack-links,)/);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("a target that knows the links is not held back by them", () => {
    const ALL = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links";
    const f = gated("echo app-stack-links", ALL);
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", ALL), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.1.0");
  });

  it("refuses a downgrade while a notification channel exists (exit 8), naming only that feature", () => {
    const ALL = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications";
    const f = gated("echo notifications", ALL);
    // The target knows everything but the notifications.
    const target = makeArchive("0.1.0", "0.1.0", "", "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links");
    const r = update(["--archive", target, "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["notifications", "--allow-feature-loss", "remove the notification channels"]) expect(r.err).toContain(t);
    expect(r.err).toMatch(/does not know notifications, which this panel uses/);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("a target that knows the notifications is not held back by a channel", () => {
    const ALL = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications";
    const f = gated("echo notifications", ALL);
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", ALL), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.1.0");
  });

  it("refuses a downgrade while a nightly backup of an application exists (exit 8), and names every way out", () => {
    const known = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications app-tasks";
    const f = gated("echo app-backup-schedule", `${known} app-backup-schedule`);
    // the target knows everything but the nightly backup of the applications
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toMatch(/0\.1\.0 does not know app-backup-schedule, which this panel uses/);
    // Turning the switch off does not lift it: the copies already made stay, and the text says how they go.
    for (const t of [
      "turning the switch off alone does not lift this",
      "those of a live application never age out (it keeps its newest ones)",
      "delete the application (its nightly backups age out once the retention period is over)",
      "--allow-feature-loss",
    ]) {
      expect(r.err).toContain(t);
    }
    expect(r.err).not.toContain("wait until the nightly backups");
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2", "app-routing-options", "app-stack-backups", "app-stack-links", "notifications", "app-tasks"]) {
      expect(r.err).not.toContain(t);
    }
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("refuses a downgrade while an application has backup destinations of its own (exit 8), and says how to lift it (ADR-0038 K14)", () => {
    const known = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications app-tasks app-backup-schedule";
    const f = gated("echo app-backup-targets", `${known} app-backup-targets`);
    // the target knows everything but the choice of the destinations of one application
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toMatch(/0\.1\.0 does not know app-backup-targets, which this panel uses/);
    for (const t of [
      "set the backup destinations of every application back to the default ones",
      "would save each of those applications to the default destinations",
      "--allow-feature-loss",
    ]) {
      expect(r.err).toContain(t);
    }
    // ("backup-targets" is left out: it is the end of the name of this feature)
    for (const t of ["manual-tls", "site-templates", "app-stacks", "app-format-v2", "app-routing-options", "app-stack-backups", "app-stack-links", "notifications", "app-tasks", "app-backup-schedule"]) {
      expect(r.err).not.toContain(t);
    }
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
    // Forced: the older release is installed, and the choice stays unreachable.
    const forced = gated("echo app-backup-targets", `${known} app-backup-targets`);
    const done = update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade", "--allow-feature-loss"], forced.env);
    expect(done.code, done.err).toBe(0);
    expect(done.err).toContain("app-backup-targets stays unreachable");
  });

  it("refuses a downgrade while an application template declares tasks (exit 8), unless forced (ADR-0042)", () => {
    const features = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications app-tasks app-backup-schedule app-backup-targets app-health-exec";
    const f = gated("echo app-tasks", features);
    const r = update(["--archive", old(), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    for (const t of ["app-tasks", "--allow-feature-loss", "declares tasks"]) expect(r.err).toContain(t);
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2", "app-routing-options", "app-stack-backups", "app-stack-links", "notifications", "app-backup-schedule", "app-backup-targets"]) {
      expect(r.err).not.toContain(t);
    }
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");

    const forced = gated("echo app-tasks", features);
    const done = update(["--archive", old(), "--allow-downgrade", "--allow-feature-loss"], forced.env);
    expect(done.code, done.err).toBe(0);
    expect(done.err).toContain("app-tasks stays unreachable");
    expect(cur(forced.root)).toBe("releases/0.1.0");
    // Nothing in use: the older release is installed without the flag.
    const unused = gated("true", features);
    expect(update(["--archive", old(), "--allow-downgrade"], unused.env).code).toBe(0);
  });

  it("refuses a downgrade while a health check by a command is stored (exit 8), unless forced (ADR-0036 2.12)", () => {
    const features = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications app-tasks app-backup-schedule app-backup-targets app-health-exec";
    const f = gated("echo app-health-exec", features);
    const r = update(["--archive", old(), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toMatch(/0\.1\.0 does not know app-health-exec, which this panel uses/);
    for (const t of ["--allow-feature-loss", "checks its health by a command", "cannot be taken back"]) expect(r.err).toContain(t);
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2", "app-routing-options", "app-stack-backups", "app-stack-links", "notifications", "app-tasks", "app-backup-schedule", "app-backup-targets"]) {
      expect(r.err).not.toContain(t);
    }
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");

    const forced = gated("echo app-health-exec", features);
    const done = update(["--archive", old(), "--allow-downgrade", "--allow-feature-loss"], forced.env);
    expect(done.code, done.err).toBe(0);
    expect(done.err).toContain("app-health-exec stays unreachable");
    expect(cur(forced.root)).toBe("releases/0.1.0");
    // A target release that lists the feature needs no flag, and nothing in use needs none either.
    const known = gated("echo app-health-exec", features);
    expect(update(["--archive", makeArchive("0.1.0", "0.1.0", "", features), "--allow-downgrade"], known.env).code).toBe(0);
    const unused = gated("true", features);
    expect(update(["--archive", old(), "--allow-downgrade"], unused.env).code).toBe(0);
  });

  it("refuses a downgrade while an application template reads the address of its application (exit 8), unless forced (ADR-0036 8.13)", () => {
    const known = "manual-tls backup-targets site-templates app-stacks app-format-v2 app-routing-options app-stack-backups app-stack-links notifications app-tasks app-backup-schedule app-backup-targets app-health-exec";
    const f = gated("echo app-address-values", `${known} app-address-values`);
    // the target knows everything but the address values
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toMatch(/0\.1\.0 does not know app-address-values, which this panel uses/);
    for (const t of ["HP_APP_HOST", "HP_APP_URL", "--allow-feature-loss"]) expect(r.err).toContain(t);
    for (const t of ["manual-tls", "backup-targets", "site-templates", "app-stacks", "app-format-v2", "app-routing-options", "app-stack-backups", "app-stack-links", "notifications", "app-tasks", "app-backup-schedule", "app-backup-targets", "app-health-exec"]) {
      expect(r.err).not.toContain(t);
    }
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");

    const forced = gated("echo app-address-values", `${known} app-address-values`);
    const done = update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade", "--allow-feature-loss"], forced.env);
    expect(done.code, done.err).toBe(0);
    expect(done.err).toContain("app-address-values stays unreachable");
    expect(cur(forced.root)).toBe("releases/0.1.0");
    // A target that knows the values is not held back; nothing in use lets any older release through.
    const knows = gated("echo app-address-values", `${known} app-address-values`);
    expect(update(["--archive", makeArchive("0.1.0", "0.1.0", "", `${known} app-address-values`), "--allow-downgrade"], knows.env).code).toBe(0);
    const unused = gated("true", `${known} app-address-values`);
    expect(update(["--archive", makeArchive("0.1.0", "0.1.0", "", known), "--allow-downgrade"], unused.env).code).toBe(0);
  });

  it.each(["customer-branding", "branding-domains"])("refuses a downgrade that drops %s before switching releases", (feature) => {
    const f = gated(`echo ${feature}`, "customer-branding branding-domains");
    const r = update(["--archive", old(), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toContain(`does not know ${feature}`);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("--allow-feature-loss lets the downgrade through", () => {
    const f = gated("echo manual-tls");
    const r = update(["--archive", old(), "--allow-downgrade", "--allow-feature-loss"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(r.err).toContain("manual-tls");
  });

  it("fails closed when the database cannot be asked", () => {
    const f = gated("exit 1");
    const r = update(["--archive", old(), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(8);
    expect(r.err).toContain("Cannot tell");
    expect(cur(f.root)).toBe("releases/0.2.0");
  });

  it("proceeds when no lacking feature is in use", () => {
    const f = gated("true");
    expect(update(["--archive", old(), "--allow-downgrade"], f.env).code).toBe(0);
    expect(asked(f)).toBe(true);
    expect(cur(f.root)).toBe("releases/0.1.0");
  });

  it("an in-use feature the target knows does not block, and the database is not asked", () => {
    const f = gated("echo manual-tls");
    const r = update(["--archive", makeArchive("0.1.0", "0.1.0", "", BOTH), "--allow-downgrade"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(asked(f)).toBe(false);
  });

  it("a release without a features list is never gated", () => {
    const f = fixture("0.2.0", [], "", { featuresCmd: "echo manual-tls" });
    expect(update(["--archive", old(), "--allow-downgrade"], f.env).code).toBe(0);
    expect(asked(f)).toBe(false);
  });

  it("an upgrade never asks the database", () => {
    const f = gated("echo manual-tls");
    const r = update(["--archive", makeArchive("0.3.0", "0.3.0", "", "")], f.env);
    expect(r.code, r.err).toBe(0);
    expect(asked(f)).toBe(false);
  });

  it("refuses HP_FEATURES_CMD as root", () => {
    if (process.getuid?.() !== 0) return;
    expect(update(["--archive", old()], { HP_FEATURES_CMD: "/bin/true" }).code).toBe(2);
  });

  it("the dry-run plan names --allow-feature-loss and exit 8", () => {
    const r = update(["--version", "0.1.0", "--dry-run"], fixture("0.2.0").env);
    expect(r.out).toContain("--allow-feature-loss");
    expect(r.out).toContain("(exit 8)");
  });
});

describe("update.sh worker bootstrap", () => {
  function worker(failedFile = "") {
    const f = fixture("0.1.0");
    writeFileSync(join(f.d, "worker-mode"), "");
    writeFileSync(join(f.d, "install"), `#!/usr/bin/env bash
echo "$*" >> "$HP_STATE_DIR/install.log"
[[ "$*" != *"/releases/0.2.0/infra/"*"/$FAIL_FILE "* ]]
`, { mode: 0o755 });
    const env = { ...f.env, HP_BOOTSTRAP_CMD: "", HP_STATE_DIR: f.d, FAIL_FILE: failedFile, PATH: `${f.d}:${process.env.PATH}` };
    const marker = failedFile === "hp-decommission-worker" ? "infra/linux/hp-decommission-worker" : "";
    const result = update(["--archive", makeArchive("0.2.0", "0.2.0", marker)], env);
    return { ...result, current: cur(f.root), installs: readFileSync(join(f.d, "install.log"), "utf8"), units: readFileSync(f.log, "utf8") };
  }

  it.each(["hp-host-agent.service", "hosting-panel-tmpfiles.conf", "hp-update", "hp-decommission-worker"])(
    "stops at a failed %s install and restores the previous units",
    (file) => {
      const r = worker(file);
      expect(r.code, r.err).toBe(1);
      expect(r.err).toContain("Bootstrap of 0.2.0 failed");
      expect(r.current).toBe("releases/0.1.0");
      expect(r.installs).not.toContain("/0.2.0/infra/linux/nftables-dedicated.conf");
      expect(r.installs).toContain("/0.1.0/infra/systemd/hp-host-agent.service");
      expect(r.units).toBe("daemon-reload\n");
    },
  );

  it("can install a release without the optional decommission files", () => {
    const r = worker();
    expect(r.code, r.err).toBe(0);
    expect(r.current).toBe("releases/0.2.0");
    expect(r.installs).not.toContain("decommission");
    expect(r.units).toContain("restart hp-host-agent hp-docker-executor");
  });
});

describe("update.sh", () => {
  it("update swaps current and prunes on healthy restart", () => {
    const f = fixture("0.1.0", ["0.0.1", "0.0.2", "0.0.3"]);
    const r = update(["--archive", makeArchive("0.2.0")], f.env);
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.2.0");
    const log = readFileSync(f.log, "utf8");
    expect(log.split("\n").filter((l) => l.startsWith("restart"))).toEqual([RESTART]);
    expect(log).toContain("daemon-reload");
    expect(log.split(/\s+/)).not.toContain("docker");
    expect(log).not.toContain("docker.service");
    expect(log).not.toContain("nftables");
    expect(readFileSync(join(f.d, "bootstrap.log"), "utf8")).toContain(join(f.root, "releases/0.2.0"));
    expect(existsSync(join(f.root, "releases/0.1.0"))).toBe(true);
    expect(existsSync(join(f.root, "releases/0.0.3"))).toBe(true);
    expect(existsSync(join(f.root, "releases/0.0.2"))).toBe(false);
    expect(r.out).toContain("updated 0.1.0 → 0.2.0");
  });

  it("update rolls back when health check fails", () => {
    const f = fixture("0.1.0", ["0.0.1", "0.0.2", "0.0.3"], "0.2.0");
    const r = update(["--archive", makeArchive("0.2.0")], f.env);
    expect(r.code).toBe(6);
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(restarts(f.log)).toBe(2);
    expect(r.out + r.err).toContain("rolled back to 0.1.0");
    // No prune on failure; the failed release stays for inspection.
    expect(existsSync(join(f.root, "releases/0.0.1"))).toBe(true);
    expect(existsSync(join(f.root, "releases/0.2.0"))).toBe(true);
    // The previous release's bootstrap restores its units.
    expect(readFileSync(join(f.d, "bootstrap.log"), "utf8")).toContain(join(f.root, "releases/0.1.0"));
  });

  it("exits 7 naming both versions when the rollback is unhealthy too", () => {
    const f = fixture("0.1.0", [], "*");
    const r = update(["--archive", makeArchive("0.2.0")], f.env);
    expect(r.code).toBe(7);
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(r.err).toContain("0.1.0");
    expect(r.err).toContain("0.2.0");
  });

  it("update refuses downgrade without flag", () => {
    const f = fixture("0.2.0");
    const archive = makeArchive("0.1.0");
    expect(update(["--archive", archive], f.env).code).toBe(2);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
    expect(update(["--archive", archive, "--allow-downgrade"], f.env).code).toBe(0);
    expect(cur(f.root)).toBe("releases/0.1.0");
  });

  it("update is a no-op for the same version", () => {
    const f = fixture("0.2.0");
    const r = update(["--archive", makeArchive("0.2.0")], f.env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("already up to date");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("update aborts on checksum mismatch before touching releases", () => {
    const f = fixture("0.1.0");
    const archive = makeArchive("0.2.0");
    sh(`printf x >> "${archive}"`);
    const r = update(["--archive", archive], f.env);
    expect(r.code).toBe(4);
    expect(existsSync(join(f.root, "releases/0.2.0"))).toBe(false);
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("refuses a mislabelled archive (name 0.3.0, content 0.2.0) with exit 2, current untouched", () => {
    const f = fixture("0.2.0");
    writeFileSync(join(f.root, "releases/0.2.0/ORIGINAL"), "");
    const r = update(["--archive", makeArchive("0.3.0", "0.2.0")], f.env);
    expect(r.code).toBe(2);
    expect(r.err).toContain("mislabelled");
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(existsSync(join(f.root, "releases/0.2.0/ORIGINAL"))).toBe(true);
    expect(existsSync(join(f.root, "releases/0.3.0"))).toBe(false);
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("installs the private copy of --archive, not the original path (no swap after verify)", () => {
    const f = fixture("0.1.0");
    const archive = makeArchive("0.2.0");
    const evil = makeArchive("0.2.0", "0.2.0", "EVIL");
    const bin = join(f.d, "bin");
    mkdirSync(bin);
    // Every tar run first swaps the operator's original for another archive, as an attacker
    // racing the verify/extract window would.
    writeFileSync(join(bin, "tar"), `#!/usr/bin/env bash\ncp "${evil}" "${archive}"\nexec /usr/bin/tar "$@"\n`, { mode: 0o755 });
    const r = update(["--archive", archive], { ...f.env, PATH: `${bin}:${process.env.PATH}` });
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(existsSync(join(f.root, "releases/0.2.0/VERSION"))).toBe(true);
    expect(existsSync(join(f.root, "releases/0.2.0/EVIL"))).toBe(false);
  });

  it("refuses to run while another update holds the lock", () => {
    const f = fixture("0.1.0");
    const r = spawnSync("flock", [join(f.root, ".update.lock"), "bash", SCRIPT, "--archive", makeArchive("0.2.0")], {
      encoding: "utf8",
      env: { ...process.env, ...f.env }
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Another update is running");
    expect(cur(f.root)).toBe("releases/0.1.0");
  });

  it("requires root unless running against a test HP_ROOT", () => {
    if (process.getuid?.() === 0) return;
    expect(update(["--archive", makeArchive("0.2.0")], { HP_ROOT: "" }).code).toBe(1);
  });

  it("--dry-run changes nothing and, without --archive, says what to pass", () => {
    const f = fixture("0.1.0");
    const r = update(["--version", "0.2.0", "--dry-run"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("[STEP 1/");
    expect(r.out).toContain("pass --archive to print the new release's packages");
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(existsSync(join(f.root, "releases/0.2.0"))).toBe(false);
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("--dry-run --archive checks the checksum (exit 4) and the VERSION (exit 2) and needs the archive's infra (exit 1), changing nothing", () => {
    const f = fixture("0.1.0");
    const bad = makeArchive("0.2.0");
    sh(`printf x >> "${bad}"`);
    expect(update(["--archive", bad, "--dry-run"], f.env).code).toBe(4);
    expect(update(["--archive", makeArchive("0.3.0", "0.2.0"), "--dry-run"], f.env).code).toBe(2);
    const r = update(["--archive", makeArchive("0.2.0"), "--dry-run"], f.env);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Cannot read hosting-panel-0.2.0/infra");
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(readdirSync(join(f.root, "releases"))).toEqual(["0.1.0"]);
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it.skipIf(!hasHost)("--dry-run --archive from a layout an older version left prints what the new bootstrap adds", () => {
    const f = fixture("0.5.0");
    const listing = () => readdirSync(f.root, { recursive: true }).map(String).sort();
    const before = listing();
    const images: string[] = releaseImages(contracts, DEFAULT_TRAEFIK_IMAGE);
    const d = tmp();
    writeReleaseTree(join(d, "src"), "9.9.9", images);
    const name = "hosting-panel-9.9.9-linux-x64.tar.gz";
    sh(`cd "${d}" && tar -czf "${name}" -C src hosting-panel-9.9.9 && sha256sum "${name}" > "${name}.sha256"`);
    const r = update(["--archive", join(d, name), "--dry-run"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("current: 0.5.0");
    const pathUnits = ["api", "web", "docker-executor", "host-agent"].map((s) => `hp-unit-restart@hp-${s}.path`);
    for (const s of [
      `systemctl enable --now ${[...pathUnits, "hp-panel-update.path", "hp-os-refresh.path", "hp-os-upgrade.path"].join(" ")}`,
      ...["hp-unit-restart@.path", "hp-unit-restart@.service", "hp-panel-update.path", "hp-panel-update.service"].map((u) => `/etc/systemd/system/${u}`),
      ...["hp-os-refresh.path", "hp-os-refresh.service", "hp-os-upgrade.path", "hp-os-upgrade.service"].map((u) => `/etc/systemd/system/${u}`),
      "/usr/local/sbin/hp-restore-panel",
      "/etc/hosting-panel/backup.key",
      ...["sftp", "phpmyadmin", "backups", "panel-dump"].map((p) => `/var/lib/hosting-panel/${p}`),
      "/run/hosting-panel/host-jobs",
      "/run/hosting-panel/acme-dns",
      "ingress/dynamic/manual-certs",
      "/var/lib/hosting-panel/local-repos (2770 hp-executor:hp-executor, HP_BACKUP_LOCAL_ROOT)",
      "unattended-upgrades",
      "2222 (site SFTP)",
      "127.0.0.1:8306"
    ]) {
      expect(r.out).toContain(s);
    }
    const line = (i: string) => `Image (pulled by hp-docker-executor, never by this script): ${i}`;
    const printed = r.out.split("\n").filter((l) => l.includes("Image (pulled by")).map((l) => l.slice(l.indexOf("Image (")));
    expect(printed).toEqual(images.map(line));
    for (const i of [contracts.SFTP_IMAGE, contracts.PHPMYADMIN_IMAGE, contracts.RESTIC_IMAGE]) expect(r.out).toContain(line(i));
    const pkgLine = r.out.indexOf("[DRY-RUN] Would install with apt-get, before anything else");
    expect(pkgLine).toBeGreaterThan(-1);
    expect(pkgLine).toBeLessThan(r.out.indexOf("[DRY-RUN] Would ensure system group: hp-ipc"));
    expect(r.out).toContain("80, 443 (Traefik) and 2222 (site SFTP) published by Docker on all addresses, where of the base rules only the block list filters them");
    expect([listing(), cur(f.root)]).toEqual([before, "releases/0.5.0"]);
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("the bootstrap installs missing OS packages first, flags changed rules and never runs nft", () => {
    const boot = readFileSync(resolve(__dirname, "bootstrap-dedicated.sh"), "utf8");
    const step = boot.indexOf('MISSING_PACKAGES="$(missing_os_packages)"');
    expect(step).toBeGreaterThan(boot.indexOf("Live provisioning requires root privileges"));
    expect(step).toBeLessThan(boot.indexOf("groupadd"));
    expect(boot).toContain("; nothing else was changed.");
    const flag = boot.indexOf("on Administration > Firewall use Apply base rules.");
    expect(flag).toBeGreaterThan(boot.indexOf('cmp -s "${NFTABLES_SRC_FILE}" /etc/nftables.d/hosting-panel.nft'));
    expect(flag).toBeLessThan(boot.indexOf('install -m 0644 -o root -g root "${NFTABLES_SRC_FILE}" /etc/nftables.d/hosting-panel.nft'));
    expect(boot).not.toMatch(/^\s*(nft|sudo nft|\{?\s*nft)\s/m);
    expect(boot).not.toMatch(/\$\(\s*nft\s|\|\|\s*nft\s|&&\s*nft\s/);
  });

  it("downloads into a fresh private dir, ignores a planted one, removes it afterwards", () => {
    const f = fixture("0.1.0");
    const archive = makeArchive("0.2.0");
    const tmpDir = join(f.d, "tmp");
    const planted = join(tmpDir, "hosting-panel-update");
    mkdirSync(planted, { recursive: true });
    writeFileSync(join(planted, "hosting-panel-0.2.0-linux-x64.tar.gz"), "evil");
    const bin = join(f.d, "bin");
    mkdirSync(bin);
    const curlLog = join(f.d, "curl.log");
    // Fake curl: answers the GitHub API and serves the fixture archive/.sha256 to -o <file>.
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash
out=""; url=""; while (($#)); do case "$1" in -o) out="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
case "$url" in
  *api.github.com*) echo '{"tag_name": "v0.2.0"}' ;;
  *.sha256) cp "${archive}.sha256" "$out"; echo "$(dirname "$out") $(stat -c %a "$(dirname "$out")")" >> "${curlLog}" ;;
  *) cp "${archive}" "$out" ;;
esac
`,
      { mode: 0o755 }
    );
    const r = update([], { ...f.env, TMPDIR: tmpDir, PATH: `${bin}:${process.env.PATH}` });
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.2.0");
    const [dir, mode] = readFileSync(curlLog, "utf8").trim().split(" ");
    expect(dir.startsWith(`${tmpDir}/`)).toBe(true);
    expect(dir).not.toBe(planted);
    expect(mode).toBe("700");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(planted, "hosting-panel-0.2.0-linux-x64.tar.gz"), "utf8")).toBe("evil");
  });

  it("installer and updater never download into a fixed shared path", () => {
    for (const s of ["install.sh", "update.sh"]) {
      expect(readFileSync(resolve(__dirname, s), "utf8")).not.toMatch(/\/var\/tmp\/hosting-panel/);
    }
  });

  it("health check gives up early when a unit has failed", () => {
    const d = tmp();
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    writeFileSync(join(d, "systemctl"), "#!/bin/sh\n[ \"$1\" = is-failed ]\n", { mode: 0o755 });
    const start = Date.now();
    const r = spawnSync("bash", ["-c", `source "${resolve(__dirname, "lib/common.sh")}"; panel_health_check 127.0.0.1 90`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SYSTEMCTL: join(d, "systemctl") }
    });
    expect(r.status).toBe(1);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(r.stdout.match(/waiting for health/g)).toHaveLength(1);
  });

  /**
   * Runs panel_health_check with curl exiting <curlRc> and the given systemctl stub body; with
   * <executorEnv>, also an executor.env with that content and a docker stub printing <proxyRunning>.
   */
  function healthCheck(curlRc: number, systemctl: string, timeout: number, executorEnv?: string, proxyRunning = "true") {
    const d = tmp();
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nexit ${curlRc}\n`, { mode: 0o755 });
    writeFileSync(join(d, "systemctl"), `#!/usr/bin/env bash\n${systemctl}\n`, { mode: 0o755 });
    writeFileSync(join(d, "docker"), `#!/bin/sh\necho "$*" >> "${d}/docker.log"\necho ${proxyRunning}\n`, { mode: 0o755 });
    const envFile = join(d, "executor.env");
    if (executorEnv !== undefined) writeFileSync(envFile, executorEnv);
    const start = Date.now();
    const r = spawnSync("bash", ["-c", `source "${resolve(__dirname, "lib/common.sh")}"; panel_health_check 127.0.0.1 ${timeout} "${envFile}"`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SYSTEMCTL: join(d, "systemctl"), HP_DOCKER_CMD: join(d, "docker") }
    });
    const dockerLog = existsSync(join(d, "docker.log")) ? readFileSync(join(d, "docker.log"), "utf8") : "";
    return { code: r.status, ms: Date.now() - start, err: r.stderr, dockerLog };
  }
  const ACTIVE = `case "$1" in is-active) exit 0;; is-failed) exit 1;; show) printf 'active\\nrunning\\n';; esac`;

  it("health check passes when probes answer and all four units are active", () => {
    expect(healthCheck(0, ACTIVE, 30).code).toBe(0);
  });

  it("health check waits for hp_ingress_proxy when the panel ingress is enabled", () => {
    const r = healthCheck(0, ACTIVE, 1, "HP_PANEL_HOSTNAME=panel.example.com\n", "false");
    expect(r.code).toBe(1);
    expect(r.dockerLog).toContain("inspect -f {{.State.Running}} hp_ingress_proxy");
    expect(healthCheck(0, ACTIVE, 30, "HP_PANEL_HOSTNAME=panel.example.com\n", "true").code).toBe(0);
  }, 15_000);

  it("health check skips the proxy when the panel ingress is disabled", () => {
    const r = healthCheck(0, ACTIVE, 30, "HP_PANEL_HOSTNAME=\n", "false");
    expect(r.code).toBe(0);
    expect(r.dockerLog).toBe("");
  });

  it("health check is not satisfied by HTTP probes while a daemon unit is down", () => {
    // hp-host-agent inactive (dead): not failed, not crash-looping, so only the timeout ends it.
    const r = healthCheck(0, `[[ "$1 $3" == "is-active hp-host-agent" ]] && exit 3\n${ACTIVE}`, 1);
    expect(r.code).toBe(1);
  }, 15_000);

  it("health check gives up early when a unit is crash-looping (activating/auto-restart)", () => {
    const r = healthCheck(
      7,
      `case "$1" in is-active) exit 3;; is-failed) exit 1;; show) [[ "$5" == hp-api ]] && printf 'activating\\nauto-restart\\n' || printf 'active\\nrunning\\n';; esac`,
      90
    );
    expect(r.code).toBe(1);
    expect(r.ms).toBeLessThan(10_000);
    expect(r.err).toContain("hp-api is crash-looping");
  });

  it("rejects bad arguments with exit 2", () => {
    const f = fixture("0.1.0");
    expect(update(["--version", "x"], f.env).code).toBe(2);
    expect(update(["--bogus"], f.env).code).toBe(2);
  });
});

describe("update.sh installs the Node.js its release names (issue #302)", () => {
  const OLD = "26.0.0";
  const NEW = "26.1.0";
  const stubNode = (v: string, broken = false) => `#!/usr/bin/env bash\n${broken ? "exit 1" : `[[ "$1" == --version ]] && echo v${v}`}\nexit 0\n`;

  /**
   * A server whose /usr/bin/node (a link under test) runs `installed`, with `current` 0.1.0 naming it. `dist` is the
   * stub nodejs.org: the versions it serves, each with the way it is spoiled (none, a wrong checksum, a binary that
   * does not run). Every restart logs where the link pointed, every bootstrap what was there, every curl its arguments.
   */
  function nodeFixture(installed: string, opts: { dist?: Record<string, { badSum?: boolean; broken?: boolean }>; healthFailsFor?: string; releases?: Record<string, string> } = {}) {
    const f = fixture("0.1.0", Object.keys(opts.releases ?? {}), opts.healthFailsFor ?? "");
    const nodeDir = join(f.d, "opt");
    const link = join(f.d, "usr-bin-node");
    const distDir = join(f.d, "dist");
    const name = (n: string, body: string) => {
      writeFileSync(join(f.d, n), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
      return join(f.d, n);
    };
    const meta = (v: string, node: string) => writeFileSync(join(f.root, "releases", v, "RELEASE.json"), `${JSON.stringify({ version: v, features: "", node }, null, 2)}\n`);
    meta("0.1.0", installed);
    for (const [v, node] of Object.entries(opts.releases ?? {})) meta(v, node);
    const put = (v: string) => {
      mkdirSync(join(nodeDir, `node-v${v}`, "bin"), { recursive: true });
      writeFileSync(join(nodeDir, `node-v${v}`, "bin", "node"), stubNode(v), { mode: 0o755 });
    };
    put(installed);
    symlinkSync(join(nodeDir, `node-v${installed}`, "bin", "node"), link);
    for (const [v, how] of Object.entries(opts.dist ?? {})) {
      const top = `node-v${v}-linux-x64`;
      const tarball = `${top}.tar.xz`;
      mkdirSync(join(f.d, "nodesrc", top, "bin"), { recursive: true });
      writeFileSync(join(f.d, "nodesrc", top, "bin", "node"), stubNode(v, how.broken), { mode: 0o755 });
      mkdirSync(join(distDir, `v${v}`), { recursive: true });
      sh(`cd "${f.d}/nodesrc" && tar -cJf "${distDir}/v${v}/${tarball}" "${top}"`);
      const sum = how.badSum ? "0".repeat(64) : spawnSync("sha256sum", [join(distDir, `v${v}`, tarball)], { encoding: "utf8" }).stdout.split(" ")[0];
      writeFileSync(join(distDir, `v${v}`, "SHASUMS256.txt"), `${sum}  ${tarball}\n`);
    }
    const atRestart = join(f.d, "node-at-restart.log");
    const bootstrapLog = join(f.d, "node-bootstrap.log");
    const curlLog = join(f.d, "curl.log");
    mkdirSync(join(f.d, "bin"));
    writeFileSync(join(f.d, "bin", "curl"), `#!/usr/bin/env bash\necho "$*" >> "${curlLog}"\nexec /usr/bin/curl "$@"\n`, { mode: 0o755 });
    const env = {
      ...f.env,
      HP_NODE_LINK: link,
      HP_NODE_DIR: nodeDir,
      HP_NODE_DIST: `file://${distDir}`,
      PATH: `${join(f.d, "bin")}:${process.env.PATH}`,
      HP_SYSTEMCTL: name("systemctl-node", `echo "$*" >> "${f.log}"\nif [[ "$1" == restart ]]; then readlink "${link}" >> "${atRestart}"; fi`),
      HP_BOOTSTRAP_CMD: name("bootstrap-node", `echo "$1 folders=$(ls "${nodeDir}" | tr '\\n' ' ') link=$(readlink "${link}")" >> "${bootstrapLog}"`)
    };
    const target = (v: string) => join(nodeDir, `node-v${v}`, "bin", "node");
    const restarts = () => (existsSync(atRestart) ? readFileSync(atRestart, "utf8").split("\n").filter(Boolean) : []);
    const downloads = () => (existsSync(curlLog) ? readFileSync(curlLog, "utf8").split("\n").filter(Boolean) : []);
    const running = () => spawnSync(link, ["--version"], { encoding: "utf8" }).stdout.trim();
    const bootstraps = () => (existsSync(bootstrapLog) ? readFileSync(bootstrapLog, "utf8") : "");
    return { ...f, env, nodeDir, link, target, restarts, downloads, running, bootstraps };
  }
  const release = (node?: string, version = "0.2.0") => makeArchive(version, version, "", "", node);

  it("installs the Node.js of the release before the bootstrap and points /usr/bin/node at it with the current switch", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: {} } });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(0);
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(readlinkSync(f.link)).toBe(f.target(NEW));
    expect(f.running()).toBe(`v${NEW}`);
    // The folder is there when the bootstrap runs, the link still on the old one; the restart sees the new one.
    expect(f.bootstraps()).toContain(`node-v${NEW}`);
    expect(f.bootstraps().split("\n")[0]).toContain(`link=${f.target(OLD)}`);
    expect(f.restarts()).toEqual([f.target(NEW)]);
    // The previous release names the old one and is kept: so is its folder.
    expect(existsSync(f.target(OLD))).toBe(true);
    expect(r.out).toContain(`Node.js v${NEW}`);
  });

  it("a failed health check points /usr/bin/node back before the previous release restarts (exit 6)", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: {} }, healthFailsFor: "0.2.0" });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(6);
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(readlinkSync(f.link)).toBe(f.target(OLD));
    expect(f.running()).toBe(`v${OLD}`);
    expect(f.restarts()).toEqual([f.target(NEW), f.target(OLD)]);
  });

  it("an unhealthy rollback has the link back too (exit 7)", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: {} }, healthFailsFor: "*" });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(7);
    expect(f.restarts()).toEqual([f.target(NEW), f.target(OLD)]);
    expect(f.running()).toBe(`v${OLD}`);
  });

  it("a download failure stops the update before current is switched, with nothing restarted", () => {
    const f = nodeFixture(OLD, { dist: {} });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(1);
    expect(r.err).toContain(`Node.js v${NEW}`);
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(f.running()).toBe(`v${OLD}`);
    expect(readFileSync(f.log, "utf8")).toBe("");
    expect(f.bootstraps()).toBe("");
    expect(readdirSync(f.nodeDir)).toEqual([`node-v${OLD}`]);
  });

  it("a checksum failure stops it the same way (exit 4) and leaves no folder behind", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: { badSum: true } } });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(4);
    expect(r.err).toContain("checksum");
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(f.running()).toBe(`v${OLD}`);
    expect(readFileSync(f.log, "utf8")).toBe("");
    expect(f.bootstraps()).toBe("");
    expect(readdirSync(f.nodeDir)).toEqual([`node-v${OLD}`]);
  });

  it("a Node.js that does not run stops it before the restart, the link and current unchanged", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: { broken: true } } });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(1);
    expect(r.err).toContain(`v${NEW}`);
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(readlinkSync(f.link)).toBe(f.target(OLD));
    expect(f.restarts()).toEqual([]);
  });

  it("an update to a release that names the installed Node.js downloads nothing", () => {
    const f = nodeFixture(OLD, { dist: {} });
    const r = update(["--archive", release(OLD)], f.env);
    expect(r.code, r.err).toBe(0);
    expect(f.downloads()).toEqual([]);
    expect(readlinkSync(f.link)).toBe(f.target(OLD));
    expect(cur(f.root)).toBe("releases/0.2.0");
    expect(r.out).toContain(`Node.js v${OLD} is already installed`);
  });

  it("a release that names no Node.js leaves /usr/bin/node alone", () => {
    const f = nodeFixture(OLD, { dist: {} });
    const r = update(["--archive", release()], f.env);
    expect(r.code, r.err).toBe(0);
    expect(f.downloads()).toEqual([]);
    expect(readlinkSync(f.link)).toBe(f.target(OLD));
    expect(r.out).toContain("names no Node.js");
  });

  it("a release that names something that is not a version stops the update at once", () => {
    const f = nodeFixture(OLD, { dist: {} });
    const r = update(["--archive", release("latest")], f.env);
    expect(r.code, r.err).toBe(1);
    expect(r.err).toContain("not x.y.z");
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(readFileSync(f.log, "utf8")).toBe("");
  });

  it("refuses to replace a /usr/bin/node that is a file, before anything is switched", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: {} } });
    rmSync(f.link);
    writeFileSync(f.link, stubNode("25.0.0"), { mode: 0o755 });
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(1);
    expect(r.err).toContain("not a link");
    expect(readFileSync(f.link, "utf8")).toBe(stubNode("25.0.0"));
    expect(cur(f.root)).toBe("releases/0.1.0");
    expect(f.downloads()).toEqual([]);
  });

  it("keeps the folder of every Node.js a kept release names and removes the others", () => {
    // Kept after the update to 0.2.0: 0.2.0, 0.1.0 and the newest other one, 0.0.3.
    const f = nodeFixture(OLD, { dist: { [NEW]: {} }, releases: { "0.0.1": "25.7.0", "0.0.2": "25.7.0", "0.0.3": "25.8.0" } });
    for (const v of ["25.7.0", "25.8.0"]) {
      mkdirSync(join(f.nodeDir, `node-v${v}`, "bin"), { recursive: true });
      writeFileSync(join(f.nodeDir, `node-v${v}`, "bin", "node"), stubNode(v), { mode: 0o755 });
    }
    mkdirSync(join(f.nodeDir, "node-keep-me"));
    const r = update(["--archive", release(NEW)], f.env);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(f.root, "releases/0.0.2"))).toBe(false);
    expect(readdirSync(f.nodeDir).sort()).toEqual([`node-v${OLD}`, `node-v${NEW}`, "node-keep-me", "node-v25.8.0"].sort());
  });

  it("--dry-run --archive prints the Node.js it would install, and downloads and changes nothing", () => {
    const f = nodeFixture(OLD, { dist: { [NEW]: {} } });
    const r = update(["--archive", release(NEW), "--dry-run"], f.env);
    expect(r.out).toContain(`would install Node.js v${NEW}`);
    expect(r.out).toContain(`node-v${NEW}-linux-x64.tar.xz`);
    expect(f.downloads()).toEqual([]);
    expect(readlinkSync(f.link)).toBe(f.target(OLD));
    expect(readdirSync(f.nodeDir)).toEqual([`node-v${OLD}`]);
  });

  it("--dry-run --archive says when the Node.js of the release is already installed", () => {
    const f = nodeFixture(OLD, { dist: {} });
    const r = update(["--archive", release(OLD), "--dry-run"], f.env);
    expect(r.out).toContain(`Node.js v${OLD} is already installed`);
    expect(f.downloads()).toEqual([]);
  });

  it("--dry-run without --archive says what to pass to see the Node.js version", () => {
    const f = nodeFixture(OLD);
    const r = update(["--version", "0.2.0", "--dry-run"], f.env);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Node.js");
    expect(r.out).toContain("pass --archive to print its version");
  });

  it("refuses the Node.js test overrides as root", () => {
    if (process.getuid?.() !== 0) return;
    for (const o of ["HP_NODE_LINK", "HP_NODE_DIR", "HP_NODE_DIST"]) expect(update(["--archive", release()], { [o]: "/x" }).code).toBe(2);
  });
});
