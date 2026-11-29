import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const OS_LIB = resolve(__dirname, "lib/os.sh");
const INSTALL = resolve(__dirname, "install.sh");
const BOOTSTRAP = resolve(__dirname, "bootstrap-dedicated.sh");
const OPT = "-o DPkg::Lock::Timeout=300";
const HIT = "Hit:1 http://deb.example.org stable InRelease\n";
const LOCK = "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 4242 (apt-get)\nE: Unable to lock directory /var/lib/apt/lists/\n";
const NET = "E: Failed to fetch http://deb.example.org/dists/stable/InRelease  Temporary failure resolving 'deb.example.org'\n";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// A fake apt-get first on PATH. The nth call does what the nth word of `plan` says (the last word repeats):
// lock = what apt prints while another apt holds the package-list lock, net = a failed fetch, ok = it worked.
// Nothing here calls the real package manager.
function sandbox(plan: string[]) {
  const d = mkdtempSync(join(tmpdir(), "hp-os-lib-"));
  dirs.push(d);
  const bin = join(d, "bin");
  mkdirSync(bin);
  writeFileSync(join(d, "plan"), `${plan.join("\n")}\n`);
  writeFileSync(join(d, "calls.log"), "");
  writeFileSync(join(d, "sleeps.log"), "");
  const fake = [
    "#!/usr/bin/env bash",
    'n=$(wc -l <"$D/calls.log")',
    'printf "%s|LC_ALL=%s|DEBIAN_FRONTEND=%s\\n" "$*" "${LC_ALL-}" "${DEBIAN_FRONTEND-}" >>"$D/calls.log"',
    'mapfile -t plan <"$D/plan"',
    "((n < ${#plan[@]})) || n=$((${#plan[@]} - 1))",
    'case "${plan[n]}" in',
    "  lock)",
    '    echo "Hit:1 http://deb.example.org stable InRelease"',
    '    echo "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 4242 (apt-get)" >&2',
    '    echo "E: Unable to lock directory /var/lib/apt/lists/" >&2',
    "    exit 100 ;;",
    "  net)",
    `    echo "E: Failed to fetch http://deb.example.org/dists/stable/InRelease  Temporary failure resolving 'deb.example.org'" >&2`,
    "    exit 100 ;;",
    '  *) echo "Reading package lists... Done" ;;',
    "esac",
  ].join("\n");
  writeFileSync(join(bin, "apt-get"), `${fake}\n`);
  chmodSync(join(bin, "apt-get"), 0o755);
  return { d, bin };
}

/** Runs `body` in bash after sourcing `source`, with `sleep` replaced by a function that only writes down its argument. */
function run(plan: string[], body: string, source = OS_LIB) {
  const { d, bin } = sandbox(plan);
  const r = spawnSync(
    "bash",
    ["-c", `source "${source}"; sleep() { printf '%s\\n' "$1" >>"$D/sleeps.log"; }; ${body}`],
    { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, D: d } },
  );
  const lines = (f: string) => readFileSync(join(d, f), "utf8").split("\n").filter(Boolean);
  return { code: r.status, out: r.stdout, err: r.stderr, calls: lines("calls.log"), sleeps: lines("sleeps.log"), d, bin };
}

describe("apt_get (lib/os.sh)", () => {
  it("waits for the dpkg lock on every call and tries an update again while the package lists are busy", () => {
    const r = run(["lock", "lock", "ok"], "set -euo pipefail; apt_get update -q; echo reached");
    expect(r.code, r.err).toBe(0);
    // apt's own output reaches the terminal, each line on the stream it came on, and the call is repeated in the C locale.
    expect(r.out).toBe(`${HIT}${HIT}Reading package lists... Done\nreached\n`);
    expect(r.err).toBe(`${LOCK}${LOCK}`);
    expect(r.calls).toEqual(Array(3).fill(`${OPT} update -q|LC_ALL=C|DEBIAN_FRONTEND=`));
    expect(r.sleeps).toEqual(["5", "5"]);
  });

  it("does not try an update again for a failure that is not the lock, and returns apt's exit code", () => {
    const r = run(["net", "ok"], 'rc=0; apt_get update -q || rc=$?; echo "rc=$rc"');
    expect(r.out).toBe("rc=100\n");
    expect(r.err).toBe(NET);
    expect(r.calls).toEqual([`${OPT} update -q|LC_ALL=C|DEBIAN_FRONTEND=`]);
    expect(r.sleeps).toEqual([]);
  });

  it("gives up when the package lists stay busy for five minutes, and says so", () => {
    const r = run(["lock"], 'rc=0; apt_get update -q || rc=$?; echo "rc=$rc"');
    expect(r.out).toBe(`${HIT.repeat(61)}rc=100\n`);
    expect(r.calls).toHaveLength(61);
    expect(r.sleeps).toEqual(Array(60).fill("5"));
    const errLines = r.err.split("\n").filter(Boolean);
    expect(errLines.slice(0, -1).join("\n") + "\n").toBe(LOCK.repeat(61));
    expect(errLines.at(-1)).toMatch(/^\[ERROR\] The package manager was busy for 5 minutes\b/);
  });

  it("ends a busy update after the bound it is given, and a set -e caller stops there", () => {
    const r = run(["lock"], "HP_APT_BUSY_BOUND=120; HP_APT_BUSY_STEP=60; set -euo pipefail; apt_get update -q; echo reached");
    expect(r.code).toBe(100);
    expect(r.out).not.toContain("reached");
    expect(r.calls).toHaveLength(3);
    expect(r.sleeps).toEqual(["60", "60"]);
    expect(r.err).toContain("[ERROR] The package manager was busy for 2 minutes");
  });

  it("gives install and remove the lock wait, one try, apt's output untouched and apt's exit code", () => {
    const r = run(
      ["lock"],
      'rc=0; apt_get install -y -q curl gnupg || rc=$?; echo "install rc=$rc"; rc=0; apt_get remove -y -q runc || rc=$?; echo "remove rc=$rc"',
    );
    expect(r.out).toBe(`${HIT}install rc=100\n${HIT}remove rc=100\n`);
    expect(r.err).toBe(`${LOCK}${LOCK}`);
    expect(r.calls).toEqual([`${OPT} install -y -q curl gnupg|LC_ALL=|DEBIAN_FRONTEND=`, `${OPT} remove -y -q runc|LC_ALL=|DEBIAN_FRONTEND=`]);
    expect(r.sleeps).toEqual([]);
  });

  it("keeps DEBIAN_FRONTEND given in front of the call, as the bootstrap does", () => {
    const r = run(
      ["ok"],
      "set -euo pipefail; DEBIAN_FRONTEND=noninteractive apt_get update -q && DEBIAN_FRONTEND=noninteractive apt_get install -y -q a b",
    );
    expect(r.code, r.err).toBe(0);
    expect(r.calls).toEqual([
      `${OPT} update -q|LC_ALL=C|DEBIAN_FRONTEND=noninteractive`,
      `${OPT} install -y -q a b|LC_ALL=|DEBIAN_FRONTEND=noninteractive`,
    ]);
  });
});

/** The command lines of a script that call apt-get, with comments and double-quoted texts (messages, dry-run plans) left out. */
const aptCalls = (path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .map((l) => l.replace(/"[^"]*"/g, '""'))
    .filter((l) => /\bapt-get\s+(-\S+\s+)*(update|install|remove)\b/.test(l));

describe("package manager calls of the installer and the bootstrap", () => {
  it("go through apt_get: neither script holds a bare apt-get update, install or remove", () => {
    expect(aptCalls(INSTALL)).toEqual([]);
    expect(aptCalls(BOOTSTRAP)).toEqual([]);
    for (const [path, verbs] of [[INSTALL, ["update", "install", "remove"]], [BOOTSTRAP, ["update", "install"]]] as const) {
      const src = readFileSync(path, "utf8");
      for (const verb of verbs) expect(src, `${path} ${verb}`).toMatch(new RegExp(`\\bapt_get\\s+${verb}\\b`));
    }
  });
});

describe("add_apt_repo (install.sh), with its /etc/apt paths moved into a scratch directory", () => {
  // The function text is cut out of the script and run against fakes: curl, apt-get and apt-cache.
  function addRepo(plan: string[], candidate: string) {
    const { d, bin } = sandbox(plan);
    const root = join(d, "etc-apt");
    mkdirSync(join(root, "keyrings"), { recursive: true });
    mkdirSync(join(root, "sources.list.d"), { recursive: true });
    writeFileSync(join(bin, "curl"), '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && printf key >"$2"; shift; done\n', { mode: 0o755 });
    writeFileSync(join(bin, "apt-cache"), `#!/usr/bin/env bash\necho "  Candidate: ${candidate}"\n`, { mode: 0o755 });
    const body = [
      `source "${INSTALL}"`,
      `eval "$(sed -n '/^add_apt_repo() {/,/^}/p' "${INSTALL}" | sed "s#/etc/apt/#${root}/#g")"`,
      `sleep() { printf '%s\\n' "$1" >>"$D/sleeps.log"; }`,
      "set -euo pipefail",
      'add_apt_repo docker https://keys.example.org/docker.asc docker "deb http://repo.example.org stable" docker-ce "NO PACKAGE TEXT"',
      "echo added",
    ].join("\n");
    const r = spawnSync("bash", ["-c", body], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, D: d } });
    const lines = (f: string) => readFileSync(join(d, f), "utf8").split("\n").filter(Boolean);
    const list = join(root, "sources.list.d/docker.list");
    return { code: r.status, out: r.stdout, err: r.stderr, calls: lines("calls.log"), sleeps: lines("sleeps.log"), list, has: existsSync };
  }

  it("names the update, not a missing package, when the update itself failed, and does not wait a second time", () => {
    const r = addRepo(["lock"], "5:28.0");
    expect(r.code).toBe(3);
    expect(r.err).toContain(
      "[ERROR] apt-get update failed (the package manager was busy, the network, or this repository has nothing for this system yet); see the lines above, then rerun the installer.",
    );
    expect(r.err).not.toContain("NO PACKAGE TEXT");
    expect(r.has(r.list)).toBe(false);
    expect(r.calls).toHaveLength(61);
  });

  it("keeps the 'no package' text for an update that worked and found no candidate", () => {
    const r = addRepo(["ok"], "(none)");
    expect(r.code).toBe(3);
    expect(r.err).toContain("[ERROR] NO PACKAGE TEXT");
    expect(r.err).not.toContain("apt-get update failed");
    expect(r.has(r.list)).toBe(false);
    expect(r.calls).toHaveLength(2);
  });

  it("keeps the repository when the update worked and the package has a candidate", () => {
    const r = addRepo(["ok"], "5:28.0");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("added");
    expect(r.has(r.list)).toBe(true);
    expect(r.calls).toHaveLength(1);
  });
});
