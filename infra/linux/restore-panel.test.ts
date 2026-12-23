import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "restore-panel.sh");
// Sentinels only: no real key ever appears in this file.
const AKID = "AKIDSENTINEL0000RESTORE";
const SECRET = "secret-sentinel-restore-0000";
const MASTER = "ab".repeat(32);
const PGPW = "0123456789abcdef".repeat(4);
const DATABASE_URL = `postgresql://hosting_panel:${PGPW}@127.0.0.1:5432/hosting_panel`;
const TARGET = ["--endpoint", "https://s3.example.test", "--region", "eu-test-1", "--bucket", "bkt", "--prefix", "hp/old"];
const ARGS = [...TARGET, "--yes"];
const COPY_TIME = "2026-11-14T02:00:00.000Z";
const COUNT_SQL =
  "SELECT (SELECT count(*) FROM public.sites), CASE WHEN to_regclass('public.app_stacks') IS NULL THEN 0 ELSE (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.app_stacks WHERE deleted_at IS NULL', false, true, '')))[1]::text::bigint END";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Every stub but runuser logs "<user> <name> <args>[ [M]]" (M: the marker exists) and its environment. */
const PREAMBLE = `#!/usr/bin/env bash
m=""; [[ -e "$HP_ROOT/var/lib/hosting-panel/panel-restore.pending" ]] && m=" [M]"
printf '%s %s %s%s\\n' "\${STUB_USER:-root}" "$(basename "$0")" "$*" "$m" >> "$STUB_DIR/calls.log"
env >> "$STUB_DIR/env.log"
[[ -n "\${PGPASSWORD+x}" ]] && printf '%s=%s\\n' "$(basename "$0")" "$PGPASSWORD" >> "$STUB_DIR/pgpw.log"
fail() { [[ ",\${STUB_FAIL:-}," == *",$1,"* ]] && exit 1; return 0; }
`;
const STUBS: Record<string, string> = {
  // runuser -u <user> -- <cmd> ...: run the command as "<user>"; /usr/bin/node is the fetch stub.
  runuser: `[[ "$1" == -u && "$3" == -- ]] || exit 99; u="$2"; shift 3
c="$1"; shift; [[ "$c" == /usr/bin/node ]] && c="$STUB_DIR/bin/node"
STUB_USER="$u" exec "$c" "$@"`,
  // The files come out as the executor's fetch scripts write them: 0600 for a bucket (umask 077), 0660 for a local repository (umask 007).
  // STUB_FILE_MODE: the mode of both files. STUB_REPLACE=<file>:<symlink|hardlink>:<target>: that file becomes a link.
  // STUB_SWAP_DIR: the folder itself becomes a symlink to a folder that holds the same two files.
  node: `printf '%s\\n' "$@" > "$STUB_DIR/fetch.argv"; env > "$STUB_DIR/fetch.env"; cat > "$STUB_DIR/fetch.stdin"
D="$HP_PANEL_DUMP_DIR"
if [[ "$*" == *--local-repo* ]]; then umask 007; else umask 077; fi
printf 'PGDMP-stub' > "$D/restore.pgdump"; printf '%s' "\${STUB_KEY:-${MASTER}}" > "$D/restore.key"
if [[ -n "\${STUB_OVERLAP:-}" ]]; then
  STUB_OVERLAP="" HP_S3_ACCESS_KEY_ID=test HP_S3_SECRET_ACCESS_KEY=test bash "$STUB_OVERLAP" --endpoint https://s3.example.test --region eu-test-1 --bucket bkt --yes > "$STUB_DIR/second.log" 2>&1
  echo "$?" > "$STUB_DIR/second.status"
fi
[[ -z "\${STUB_FILE_MODE:-}" ]] || chmod "$STUB_FILE_MODE" "$D/restore.pgdump" "$D/restore.key"
if [[ -n "\${STUB_REPLACE:-}" ]]; then IFS=: read -r rf rk rt <<<"$STUB_REPLACE"; rm -f -- "$D/$rf"
  if [[ "$rk" == symlink ]]; then ln -s -- "$rt" "$D/$rf"; else ln -- "$rt" "$D/$rf"; fi; fi
if [[ -n "\${STUB_SWAP_DIR:-}" ]]; then mkdir -p "$STUB_DIR/swapped"; cp -p "$D"/restore.* "$STUB_DIR/swapped/"; rm -rf -- "$D"; ln -s -- "$STUB_DIR/swapped" "$D"; fi
[[ -n "\${STUB_FETCH_RC:-}" ]] && { echo "panel-fetch: stub" >&2; exit "$STUB_FETCH_RC"; }; echo '{"snapshotId":"s","time":"${COPY_TIME}"}'`,
  // `install -d` makes a folder and is not logged: it records its arguments in install-d.log.
  install: `fail install; cp -- "\${@: -2:1}" "\${@: -1}"`,
  systemctl: `fail "$1"; exit 0`,
  health: `exit 0`,
  // The fetch user: hp-executor does not exist here, so it is the user running the test (or the STUB_FETCH_UID given).
  id: `case "$*" in
  "-u hp-executor") echo "\${STUB_FETCH_UID:-$(/usr/bin/id -u)}" ;;
  *) exec /usr/bin/id "$@" ;;
esac`,
  psql: `if [[ "$*" == *"count(*)"* ]]; then fail count; echo "\${STUB_SITES:-0}|\${STUB_STACKS:-0}"; else cat > "$STUB_DIR/psql.stdin"; fail psql; fi`,
  pg_restore: `if [[ "$*" == *--data-only* ]]; then
  echo 'COPY public.schema_migrations (filename, applied_at) FROM stdin;'
  IFS=, read -ra ms <<<"\${STUB_MIGRATIONS:-0001_a.sql,0002_b.sql}"; for x in "\${ms[@]}"; do printf '%s\\t2026-11-15\\n' "$x"; done
  echo '\\.'
else cat > /dev/null; fail pg_restore; fi`,
  dropdb: `fail dropdb`,
  createdb: `fail createdb`,
  "hp-accounts": `fail hp-accounts`,
};

function fixture() {
  const d = mkdtempSync(join(tmpdir(), "hp-restore-panel-"));
  dirs.push(d);
  const root = join(d, "root");
  const bin = join(d, "bin");
  const pg = join(d, "pg");
  const rel = join(root, "opt/hosting-panel/current");
  for (const p of [bin, pg, join(root, "etc/hosting-panel"), join(root, "var/lib/hosting-panel/panel-dump"), join(root, "usr/local/sbin"), join(rel, "packages/database/dist/migrations"), join(rel, "infra/linux")]) {
    mkdirSync(p, { recursive: true });
  }
  writeFileSync(join(root, "etc/hosting-panel/backup.key"), "cd".repeat(32));
  writeFileSync(join(root, "etc/hosting-panel/executor.env"), "HP_PANEL_HOSTNAME=panel.example.test\nHP_PANEL_IPV4=192.0.2.10\n");
  writeFileSync(join(root, "etc/hosting-panel/api.env"), `NODE_ENV=production\nDATABASE_URL=${DATABASE_URL}\n`);
  for (const m of ["0001_a.sql", "0002_b.sql"]) writeFileSync(join(rel, "packages/database/dist/migrations", m), "");
  writeFileSync(join(rel, "infra/linux/hp-restore-panel.sql"), "-- the shared SQL file\n");
  writeFileSync(join(d, "calls.log"), "");
  writeFileSync(join(d, "pgpw.log"), "");
  const INSTALL_D = `if [[ "$1" == -d ]]; then printf '%s\\n' "\${*:2}" >> "$STUB_DIR/install-d.log"; [[ -z "\${STUB_INSTALL_D_RC:-}" ]] || exit "$STUB_INSTALL_D_RC"; mkdir -p -- "\${@: -1}"; exit 0; fi\n`;
  const head = (name: string) =>
    name === "runuser" || name === "id" ? "#!/usr/bin/env bash\n" : name === "install" ? PREAMBLE.replace("\n", "\n" + INSTALL_D) : PREAMBLE;
  const stub = (dir: string, name: string) => writeFileSync(join(dir, name), head(name) + STUBS[name] + "\n", { mode: 0o755 });
  for (const n of ["runuser", "node", "install", "systemctl", "health", "id"]) stub(bin, n);
  for (const n of ["psql", "pg_restore", "dropdb", "createdb"]) stub(pg, n);
  stub(join(root, "usr/local/sbin"), "hp-accounts");
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: d,
    STUB_DIR: d,
    HP_ROOT: root,
    HP_PG_BIN: pg,
    HP_SYSTEMCTL: join(bin, "systemctl"),
    HP_HEALTH_CMD: join(bin, "health"),
    HP_S3_ACCESS_KEY_ID: AKID,
    HP_S3_SECRET_ACCESS_KEY: SECRET,
  };
  const marker = join(root, "var/lib/hosting-panel/panel-restore.pending");
  const dumpDir = join(root, "var/lib/hosting-panel/panel-dump");
  const run = (args: string[] = ARGS, extra: Record<string, string> = {}, input = "") => {
    const r = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { ...env, ...extra }, input, timeout: 30_000 });
    const calls = readFileSync(join(d, "calls.log"), "utf8")
      .replaceAll(root, "$R")
      .replace(/panel-fetch\.[A-Za-z0-9]{6}/g, "panel-fetch.X")
      .split("\n")
      .filter(Boolean);
    writeFileSync(join(d, "calls.log"), "");
    return { code: r.status, out: r.stdout + r.stderr, calls };
  };
  const stateDir = join(root, "var/lib/hosting-panel");
  // What a run leaves behind: files in the hand-over folder, or any fetch folder of its own.
  const leftovers = () => [
    ...["restore.pgdump", "restore.key"].filter((f) => existsSync(join(dumpDir, f))),
    ...readdirSync(stateDir).filter((n) => n.startsWith("panel-fetch.")),
  ];
  const file = (name: string) => readFileSync(join(d, name), "utf8");
  return { d, root, env, run, marker, leftovers, file, dumpDir, stateDir };
}
const named = (calls: string[], name: string) => calls.filter((c) => c.split(" ")[1] === name);

const ORDER = [
  `root psql -X -tAc ${COUNT_SQL} -h 127.0.0.1 -U hosting_panel -d hosting_panel`,
  "hp-executor node $R/opt/hosting-panel/current/apps/docker-executor/dist/cli/panel-fetch.js --endpoint https://s3.example.test --region eu-test-1 --bucket bkt --prefix hp/old",
  "root pg_restore --data-only --table=schema_migrations --file=- $R/var/lib/hosting-panel/panel-fetch.X/restore.pgdump",
  "root systemctl stop hp-web hp-api",
  "root install -m 0400 -o hp-api -g root $R/var/lib/hosting-panel/panel-fetch.X/restore.key $R/etc/hosting-panel/secrets-master.key",
  "postgres dropdb --force --if-exists hosting_panel [M]",
  "postgres createdb -O hosting_panel hosting_panel [M]",
  "root pg_restore -h 127.0.0.1 -U hosting_panel --dbname=hosting_panel --no-owner --exit-on-error [M]",
  "root hp-accounts setup --name panel.example.test --hostname panel.example.test --ipv4 192.0.2.10 [M]",
  "root psql -X -q -v ON_ERROR_STOP=1 --single-transaction -h 127.0.0.1 -U hosting_panel -d hosting_panel -f - [M]",
  "root systemctl start hp-api hp-web",
  "root health ",
];

describe("restore-panel.sh refusals", () => {
  it("(a) a missing --bucket exits 2 with the usage", () => {
    const f = fixture();
    const r = f.run(["--endpoint", "e", "--region", "r"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("Usage:");
    expect(r.calls).toEqual([]);
  });

  it("(b) a normal user without HP_ROOT is told to run as root", () => {
    const f = fixture();
    const r = f.run(ARGS, { HP_ROOT: "" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("Run as root");
    expect(r.calls).toEqual([]);
  });

  it("(c) without backup.key nothing runs", () => {
    const f = fixture();
    rmSync(join(f.root, "etc/hosting-panel/backup.key"));
    const r = f.run();
    expect(r.code).toBe(2);
    expect(r.out).toContain("backup.key");
    expect(r.calls).toEqual([]);
  });

  // hp-accounts setup refuses these, and it runs only after the database was replaced.
  for (const [label, value] of [["a leading zero", "203.0.113.05"], ["a carriage return", "203.0.113.10\r"]]) {
    it(`(t) a saved IPv4 with ${label} is refused before anything changes`, () => {
      const f = fixture();
      writeFileSync(join(f.root, "etc/hosting-panel/executor.env"), `HP_PANEL_HOSTNAME=panel.example.test\nHP_PANEL_IPV4=${value}\n`);
      const r = f.run();
      expect(r.code).toBe(1);
      expect(r.out).toContain("Run install.sh again with --ipv4 <address>, then run this again.");
      expect(r.out).toContain("Nothing on this server was changed");
      expect(r.out).not.toContain("\r");
      expect(r.calls).toEqual([]);
      expect(f.leftovers()).toEqual([]);
    });
  }

  it("(t) a saved IPv4 the panel can record goes on to setup as before", () => {
    const f = fixture();
    writeFileSync(join(f.root, "etc/hosting-panel/executor.env"), "HP_PANEL_HOSTNAME=panel.example.test\nHP_PANEL_IPV4=203.0.113.10\n");
    const r = f.run();
    expect(r.code, r.out).toBe(0);
    expect(named(r.calls, "hp-accounts")).toEqual([
      "root hp-accounts setup --name panel.example.test --hostname panel.example.test --ipv4 203.0.113.10 [M]",
    ]);
  });

  it("(d) a panel with sites is refused before the fetch", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_SITES: "3" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("already has 3 site(s)");
    expect(r.calls).toEqual([ORDER[0]]);
  });

  it("(d) a panel with live applications and no site is refused before the fetch", () => {
    const r = fixture().run(ARGS, { STUB_STACKS: "2" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("already has 2 application(s)");
    expect(r.calls).toEqual([ORDER[0]]);
  });

  it("(d) a site count that is not only digits is refused and never printed", () => {
    const r = fixture().run(ARGS, { STUB_SITES: "1\x1b[2J" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("unexpected answer");
    expect(r.out).toContain("Nothing on this server was changed");
    expect(r.out).not.toContain("\x1b");
    expect(r.calls).toEqual([ORDER[0]]);
  });

  it("(e) with the marker of an interrupted run the site count is skipped", () => {
    const f = fixture();
    writeFileSync(f.marker, "");
    const r = f.run(ARGS, { STUB_SITES: "3" });
    expect(r.code, r.out).toBe(0);
    expect(r.calls.some((c) => c.includes("count(*)"))).toBe(false);
    expect(existsSync(f.marker)).toBe(false);
  });

  it("(f) a failed fetch stops nothing and leaves no restore files", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_FETCH_RC: "1" });
    expect(r.code).toBe(1);
    expect(named(r.calls, "systemctl")).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  it("(g) a fetched key that is not 64 hex is refused", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_KEY: "not-a-key" });
    expect(r.code).toBe(1);
    expect(named(r.calls, "systemctl")).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  it("(h) a copy made by a newer panel is refused before anything is stopped", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_MIGRATIONS: "0001_a.sql,0002_b.sql,0099_future.sql" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("0099_future.sql");
    expect(r.out).toContain("hp-update --version");
    for (const n of ["systemctl", "install", "dropdb"]) expect(named(r.calls, n)).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  it("(h) a migration name that is not a plain file name is refused", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_MIGRATIONS: "0001_a.sql,../../x.sql" });
    expect(r.code).toBe(1);
    expect(named(r.calls, "systemctl")).toEqual([]);
  });

  const DB_REFUSALS: [string, string | null][] = [
    ["no api.env", null],
    ["no DATABASE_URL", "NODE_ENV=production\n"],
    ["another user", `DATABASE_URL=postgresql://postgres:${PGPW}@127.0.0.1:5432/hosting_panel\n`],
    ["another host", `DATABASE_URL=postgresql://hosting_panel:${PGPW}@db.example.test:5432/hosting_panel\n`],
    ["an encoded password", `DATABASE_URL=postgresql://hosting_panel:a%40b@127.0.0.1:5432/hosting_panel\n`],
  ];
  for (const [label, content] of DB_REFUSALS) {
    it(`(r) ${label} in api.env is refused before anything changes`, () => {
      const f = fixture();
      const apiEnv = join(f.root, "etc/hosting-panel/api.env");
      if (content === null) rmSync(apiEnv);
      else writeFileSync(apiEnv, content);
      const r = f.run();
      expect(r.code).toBe(1);
      expect(r.out).toContain("Nothing on this server was changed");
      expect(r.out).not.toContain(PGPW);
      expect(r.calls).toEqual([]);
      expect(f.leftovers()).toEqual([]);
    });
  }
  it("(r) the three api.env refusals have their own sentences", () => {
    const outs = DB_REFUSALS.slice(0, 3).map(([, content]) => {
      const f = fixture();
      const apiEnv = join(f.root, "etc/hosting-panel/api.env");
      if (content === null) rmSync(apiEnv);
      else writeFileSync(apiEnv, content);
      return f.run().out;
    });
    expect(new Set(outs).size).toBe(3);
  });

  it.skipIf(process.getuid?.() !== 0)("(l) as root the test overrides are refused", () => {
    const f = fixture();
    const r = f.run();
    expect(r.code).toBe(2);
    expect(r.out).toContain("HP_ROOT is a test override");
  });
});

describe("restore-panel.sh happy path and keys", () => {
  it("passes cloud credentials only on stdin and preserves fresh-server restore checks", () => {
    const f = fixture();
    const input = JSON.stringify({ kind: "cloud", targetId: "bkt_" + "a".repeat(32), folder: "",
      remote: { provider: "dropbox", accessToken: SECRET } });
    const result = f.run(["--cloud", "--yes"], {}, input);
    expect(result.code, result.out).toBe(0);
    expect(f.file("fetch.stdin")).toBe(input);
    expect(f.file("fetch.argv")).toContain("--cloud");
    expect([result.out, result.calls.join(), f.file("env.log")].join()).not.toContain(SECRET);
    expect(f.leftovers()).toEqual([]);
    expect(fixture().run(["--cloud", ...ARGS], {}, input).code).toBe(2);
  });

  it("(i) runs every step in order, the marker only around the database work", () => {
    const f = fixture();
    const r = f.run();
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toEqual(ORDER);
    expect(f.file("fetch.stdin")).toBe(`${AKID}\n${SECRET}\n`);
    const fetchEnv = f.file("fetch.env");
    expect(fetchEnv).toMatch(/^HP_PANEL_DUMP_DIR=.*\/var\/lib\/hosting-panel\/panel-fetch\.[A-Za-z0-9]{6}$/m);
    expect(fetchEnv).not.toContain(`HP_PANEL_DUMP_DIR=${f.dumpDir}\n`);
    expect(fetchEnv).not.toMatch(/^HP_S3_/m);
    expect(f.file("psql.stdin")).toBe("-- the shared SQL file\n");
    expect(readFileSync(join(f.root, "etc/hosting-panel/secrets-master.key"), "utf8")).toBe(MASTER);
    expect(existsSync(f.marker)).toBe(false);
    expect(f.leftovers()).toEqual([]);
    expect(r.out).toContain("Panel restored");
  });

  it("(k) the S3 keys appear in no argument, no stub environment and no output", () => {
    const f = fixture();
    const r = f.run();
    expect(r.code, r.out).toBe(0);
    const seen = [r.calls.join("\n"), f.file("fetch.argv"), f.file("env.log"), f.file("fetch.env"), r.out].join("\n");
    for (const s of [AKID, SECRET]) expect(seen).not.toContain(s);
    expect(f.file("env.log")).not.toMatch(/^HP_S3_/m);
  });

  it("(k) without the keys in the environment it asks for them and pipes them the same way", () => {
    const f = fixture();
    const r = f.run(ARGS, { HP_S3_ACCESS_KEY_ID: "", HP_S3_SECRET_ACCESS_KEY: "" }, `${AKID}\n${SECRET}\n`);
    expect(r.code, r.out).toBe(0);
    expect(f.file("fetch.stdin")).toBe(`${AKID}\n${SECRET}\n`);
    expect([r.out, f.file("env.log")].join("\n")).not.toContain(SECRET);
  });

  it("(k) without any key it refuses before anything runs past the checks", () => {
    const f = fixture();
    const r = f.run(ARGS, { HP_S3_ACCESS_KEY_ID: "", HP_S3_SECRET_ACCESS_KEY: "" });
    expect(r.code).toBe(2);
    expect(named(r.calls, "node")).toEqual([]);
  });

  it("(p) only the site count, pg_restore and the SQL file get the database password, and only in their environment", () => {
    const f = fixture();
    const r = f.run();
    expect(r.code, r.out).toBe(0);
    expect(f.file("pgpw.log").split("\n").filter(Boolean)).toEqual([`psql=${PGPW}`, `pg_restore=${PGPW}`, `psql=${PGPW}`]);
    expect(named(r.calls, "pg_restore").at(-1)).not.toContain("--role");
    const written = [join(f.root, "etc/hosting-panel"), join(f.root, "var/lib/hosting-panel")].flatMap((dir) =>
      readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), "utf8")),
    );
    const seen = [r.calls.join("\n"), f.file("fetch.argv"), f.file("fetch.env"), r.out, ...written.filter((c) => !c.includes("DATABASE_URL="))].join("\n");
    expect(seen).not.toContain(PGPW);
  });

  it("(p) only dropdb and createdb run as the superuser, also on a run after a complete restore", () => {
    const f = fixture();
    const first = f.run();
    expect(first.code, first.out).toBe(0);
    const again = f.run();
    expect(again.code, again.out).toBe(0);
    for (const r of [first, again]) {
      expect(r.calls.filter((c) => c.startsWith("postgres ")).map((c) => c.split(" ")[1])).toEqual(["dropdb", "createdb"]);
    }
  });

  it("(q) the copy's date is shown; without --yes and with no terminal the answer is no and nothing changes", () => {
    const f = fixture();
    const yes = f.run();
    expect(yes.code, yes.out).toBe(0);
    expect(yes.out).toContain(COPY_TIME);
    for (const input of ["", "y\n"]) {
      const r = fixture().run(TARGET, {}, input);
      expect(r.code).toBe(2);
      expect(r.out).toContain(COPY_TIME);
      expect(r.out).toContain("--yes");
      for (const n of ["systemctl", "install", "dropdb", "createdb"]) expect(named(r.calls, n)).toEqual([]);
    }
    const g = fixture();
    const no = g.run(TARGET);
    expect(no.code).toBe(2);
    expect(g.leftovers()).toEqual([]);
    expect(existsSync(g.marker)).toBe(false);
  });

  it("(o) without --prefix the fetch gets no --prefix", () => {
    const f = fixture();
    const r = f.run([...TARGET.slice(0, 6), "--yes"]);
    expect(r.code, r.out).toBe(0);
    expect(f.file("fetch.argv")).not.toContain("--prefix");
  });
});

describe("restore-panel.sh failures", () => {
  it("(j, m) a failed pg_restore keeps the marker, and a second run with sites goes through", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_FAIL: "pg_restore" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("run this again");
    expect(existsSync(f.marker)).toBe(true);
    expect(r.calls.some((c) => c.includes("start"))).toBe(false);
    expect(f.leftovers()).toEqual([]);

    const again = f.run(ARGS, { STUB_SITES: "3" });
    expect(again.code, again.out).toBe(0);
    const unmarked = (c: string) => c.replace(/ \[M\]$/, "");
    expect(again.calls.map(unmarked)).toEqual(ORDER.slice(1).map(unmarked));
    expect(existsSync(f.marker)).toBe(false);
  });

  it("(n) a failed load gives each of its two causes its own next step", () => {
    const r = fixture().run(ARGS, { STUB_FAIL: "pg_restore" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("df -h");
    expect(r.out).toContain("free disk space and run this again");
    expect(r.out).toContain("may have been tampered with: do not use it");
  });

  it("(n) a failed site count names PostgreSQL and the password in api.env", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_FAIL: "count" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("systemctl status postgresql");
    expect(r.out).toContain("DATABASE_URL");
    expect(r.out).toContain("install.sh");
    expect(r.out).toContain("Nothing on this server was changed");
    expect(r.out).not.toContain(PGPW);
    expect(r.calls).toEqual([ORDER[0]]);
  });

  for (const step of ["stop", "install"]) {
    it(`(m) a failed ${step} before dropdb leaves no marker and drops nothing`, () => {
      const f = fixture();
      const r = f.run(ARGS, { STUB_FAIL: step });
      expect(r.code).toBe(1);
      expect(r.out).toContain("systemctl start hp-api hp-web");
      expect(r.out).toContain("run this again");
      expect(existsSync(f.marker)).toBe(false);
      expect(named(r.calls, "dropdb")).toEqual([]);
      expect(f.leftovers()).toEqual([]);
    });
  }

  const FETCH_MESSAGES: Record<string, string> = {
    "2": "The bucket settings were refused",
    "3": "--endpoint, --region, --bucket",
    "4": "No copy of the panel",
    "5": "backup.key",
    "6": "free space",
    "1": "Fetching the copy failed",
  };
  for (const [rc, text] of Object.entries(FETCH_MESSAGES)) {
    it(`(n) fetch exit ${rc} ends with exit 1 and its own message`, () => {
      const f = fixture();
      const r = f.run(ARGS, { STUB_FETCH_RC: rc });
      expect(r.code).toBe(1);
      expect(r.out).toContain(text);
      expect(r.out).toContain("Nothing on this server was changed");
      for (const n of ["systemctl", "dropdb", "install"]) expect(named(r.calls, n)).toEqual([]);
      expect(f.leftovers()).toEqual([]);
    });
  }
  it("(n) the six fetch messages differ", () => {
    const outs = Object.keys(FETCH_MESSAGES).map((rc) => fixture().run(ARGS, { STUB_FETCH_RC: rc }).out);
    expect(new Set(outs).size).toBe(outs.length);
  });
});

type Fix = ReturnType<typeof fixture>;
const FETCH_DIR = /^HP_PANEL_DUMP_DIR=(.*\/var\/lib\/hosting-panel\/panel-fetch\.[A-Za-z0-9]{6})$/m;
const fetchDir = (f: Fix) => FETCH_DIR.exec(f.file("fetch.env"))?.[1] ?? "";
/** The run stopped on the incomplete-copy path before it stopped, installed or loaded anything. */
const refusedAsIncomplete = (f: Fix, r: { code: number | null; out: string; calls: string[] }) => {
  expect(r.code, r.out).toBe(1);
  expect(r.out).toContain("The fetched copy is incomplete");
  expect(r.out).toContain("Nothing on this server was changed");
  for (const n of ["systemctl", "install", "pg_restore", "dropdb", "createdb", "hp-accounts"]) expect(named(r.calls, n), n).toEqual([]);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(join(f.root, "etc/hosting-panel/secrets-master.key"))).toBe(false);
  expect(f.leftovers()).toEqual([]);
};
/** A file outside the fetch folder, with valid content, for a link to point at. */
const outside = (f: Fix, name: string) => {
  const target = join(f.d, `elsewhere-${name}`);
  writeFileSync(target, name === "restore.key" ? MASTER : "PGDMP-stub");
  return target;
};

describe("restore-panel.sh fetches into a folder of its own and refuses a file it did not get", () => {
  it("(f) the fetch runs in a new folder under the state folder, made for the fetch user, and never in panel-dump", () => {
    const f = fixture();
    const r = f.run();
    expect(r.code, r.out).toBe(0);
    const dir = fetchDir(f);
    expect(dir).not.toBe("");
    expect(dir.startsWith(`${f.stateDir}/`)).toBe(true);
    expect(dir).not.toBe(f.dumpDir);
    // Only root and hp-executor can write it; the setgid bit gives the files the fetch group.
    expect(f.file("install-d.log").trim().split("\n")).toEqual([`-m 2770 -o hp-executor -g hp-executor -- ${dir}`]);
    expect(readdirSync(f.dumpDir)).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    // The name is new on every run.
    f.run();
    expect(fetchDir(f)).not.toBe(dir);
  });

  it("(f) a failed fetch and a refused question leave no folder behind", () => {
    const f = fixture();
    expect(f.run(ARGS, { STUB_FETCH_RC: "3" }).code).toBe(1);
    expect(fetchDir(f)).not.toBe("");
    expect(f.leftovers()).toEqual([]);
    // Not confirmed: the copy is already fetched when the question is asked.
    const no = f.run(TARGET);
    expect(no.code, no.out).toBe(2);
    expect(f.leftovers()).toEqual([]);
  });

  it("(f) a folder that cannot be made stops before the fetch, and leaves nothing", () => {
    const f = fixture();
    const r = f.run(ARGS, { STUB_INSTALL_D_RC: "1" });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("The folder for the copy could not be made");
    expect(r.out).toContain("Nothing on this server was changed");
    expect(named(r.calls, "node")).toEqual([]);
    expect(named(r.calls, "systemctl")).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  it("refuses a second restore during fetch and accepts a retry once the first has exited", () => {
    const f = fixture();
    const first = f.run(ARGS, { STUB_OVERLAP: SCRIPT });
    expect(f.file("second.status").trim()).toBe("1");
    expect(f.file("second.log")).toContain("Another panel restore is running");
    expect(first.code, first.out).toBe(0);
    expect(first.calls).toEqual(ORDER);
    expect(f.leftovers()).toEqual([]);
    expect(f.run().code).toBe(0);
  });

  it("(f) a folder left by an earlier run that was killed is removed", () => {
    const f = fixture();
    const old = join(f.stateDir, "panel-fetch.OLD123");
    mkdirSync(old);
    writeFileSync(join(old, "restore.key"), MASTER);
    const r = f.run();
    expect(r.code, r.out).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(f.leftovers()).toEqual([]);
  });

  describe("a bucket copy: the fetch user wrote it with umask 077", () => {
    for (const name of ["restore.key", "restore.pgdump"]) {
      it(`a symlink as ${name} is refused as incomplete, though its target has content`, () => {
        const f = fixture();
        refusedAsIncomplete(f, f.run(ARGS, { STUB_REPLACE: `${name}:symlink:${outside(f, name)}` }));
      });
      it(`a hard link as ${name} is refused as incomplete`, () => {
        const f = fixture();
        refusedAsIncomplete(f, f.run(ARGS, { STUB_REPLACE: `${name}:hardlink:${outside(f, name)}` }));
      });
    }
    it("files that the fetch user does not own are refused as incomplete", () => {
      const f = fixture();
      refusedAsIncomplete(f, f.run(ARGS, { STUB_FETCH_UID: String((process.getuid?.() ?? 1000) + 1) }));
    });
    for (const mode of ["660", "620", "602", "666", "604"]) {
      it(`files with mode ${mode} (group or other write, any access for others) are refused as incomplete`, () => {
        const f = fixture();
        refusedAsIncomplete(f, f.run(ARGS, { STUB_FILE_MODE: mode }));
      });
    }
    it("a folder replaced by a symlink to a folder with both files is refused as incomplete", () => {
      const f = fixture();
      refusedAsIncomplete(f, f.run(ARGS, { STUB_SWAP_DIR: "1" }));
    });
    it("0600 and 0640 files owned by the fetch user are accepted", () => {
      for (const mode of ["600", "640"]) {
        const r = fixture().run(ARGS, { STUB_FILE_MODE: mode });
        expect(r.code, r.out).toBe(0);
      }
    });
  });
});

describe("restore-panel.sh --local-repo", () => {
  /** A panel repository in the 2770 layout the executor leaves on the old disk (E1), outside the server's state. */
  function localFixture() {
    const f = fixture();
    const dir = join(f.d, "old-disk", "local-repos", `bkt_${"a".repeat(32)}`, "panel");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config"), "x");
    for (const n of ["keys", "data", "snapshots", "index"]) mkdirSync(join(dir, n));
    chmodSync(dir, 0o2770);
    return { ...f, dir, runLocal: (extra: string[] = [], env: Record<string, string> = {}, input = "") => f.run(["--local-repo", dir, "--yes", ...extra], env, input) };
  }
  const LOCAL_FETCH = (dir: string) =>
    `hp-executor node $R/opt/hosting-panel/current/apps/docker-executor/dist/cli/panel-fetch.js --local-repo ${dir}`;
  const localOrder = (dir: string) => ORDER.map((c) => (c.includes("panel-fetch.js") ? LOCAL_FETCH(dir) : c));

  it("(s) --local-repo with any S3 flag exits 2 with the usage and runs nothing", () => {
    const { dir, run } = localFixture();
    for (const extra of [["--endpoint", "https://s3.example.test"], ["--region", "r"], ["--bucket", "b"], ["--prefix", "p"], TARGET]) {
      const r = run(["--local-repo", dir, ...extra, "--yes"]);
      expect(r.code).toBe(2);
      expect(r.out).toContain("Usage:");
      expect(r.out).toContain("cannot be combined");
      expect(r.calls).toEqual([]);
    }
  });

  it("(s) neither group given exits 2; an incomplete S3 group names both ways", () => {
    const f = fixture();
    for (const args of [[], ["--yes"], ["--endpoint", "e", "--region", "r"]]) {
      const r = f.run(args);
      expect(r.code).toBe(2);
      expect(r.out).toContain("Give --local-repo, or --endpoint, --region and --bucket");
      expect(r.calls).toEqual([]);
    }
  });

  it("(s) a --local-repo without a value exits 2", () => {
    const r = fixture().run(["--local-repo"]);
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it("(s) the happy path runs ORDER with the local fetch line, the 2770 layout accepted", () => {
    const f = localFixture();
    const r = f.runLocal();
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toEqual(localOrder(f.dir));
    expect(r.out).toContain("Panel restored from the copy in the local repository");
    expect(r.out).not.toContain("bucket");
    expect(f.leftovers()).toEqual([]);
    expect(existsSync(f.marker)).toBe(false);
  });

  it("(s, k) --local-repo skips the key prompts: the fetch gets an empty stdin and no S3 key anywhere", () => {
    const f = localFixture();
    const r = f.runLocal([], { HP_S3_ACCESS_KEY_ID: "", HP_S3_SECRET_ACCESS_KEY: "" }, `${AKID}\n${SECRET}\n`);
    expect(r.code, r.out).toBe(0);
    expect(f.file("fetch.stdin")).toBe("");
    expect(r.out).not.toContain("S3 access key");
    const withKeys = localFixture();
    const r2 = withKeys.runLocal();
    expect(r2.code, r2.out).toBe(0);
    expect(withKeys.file("fetch.stdin")).toBe("");
    const seen = [r2.calls.join("\n"), withKeys.file("fetch.argv"), withKeys.file("env.log"), withKeys.file("fetch.env"), r2.out].join("\n");
    for (const s of [AKID, SECRET]) expect(seen).not.toContain(s);
    expect(withKeys.file("env.log")).not.toMatch(/^HP_S3_/m);
  });

  it("(s) without backup.key a local run refuses before anything runs", () => {
    const f = localFixture();
    rmSync(join(f.root, "etc/hosting-panel/backup.key"));
    const r = f.runLocal();
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
  });

  describe("the files of a local fetch (umask 007: 0660) are checked like the others", () => {
    for (const name of ["restore.key", "restore.pgdump"]) {
      it(`a symlink as ${name} is refused as incomplete`, () => {
        const f = localFixture();
        refusedAsIncomplete(f, f.runLocal([], { STUB_REPLACE: `${name}:symlink:${outside(f, name)}` }));
      });
      it(`a hard link as ${name} is refused as incomplete`, () => {
        const f = localFixture();
        refusedAsIncomplete(f, f.runLocal([], { STUB_REPLACE: `${name}:hardlink:${outside(f, name)}` }));
      });
    }
    for (const mode of ["664", "666", "604"]) {
      it(`files with mode ${mode} (any access for others) are refused as incomplete`, () => {
        const f = localFixture();
        refusedAsIncomplete(f, f.runLocal([], { STUB_FILE_MODE: mode }));
      });
    }
    it("the 0660 files of the local fetch are accepted", () => {
      const f = localFixture();
      const r = f.runLocal([], { STUB_FILE_MODE: "660" });
      expect(r.code, r.out).toBe(0);
      expect(r.calls).toEqual(localOrder(f.dir));
    });
    it("a folder replaced by a symlink is refused as incomplete", () => {
      const f = localFixture();
      refusedAsIncomplete(f, f.runLocal([], { STUB_SWAP_DIR: "1" }));
    });
  });

  describe("unsafe --local-repo values exit 2 and call nothing", () => {
    const cases: [string, (f: ReturnType<typeof localFixture>) => string | void][] = [
      ["a relative path", () => "old-disk/local-repos/x/panel"],
      ["a dot-dot", (f) => `${f.dir}/../panel`],
      ["a double slash", (f) => f.dir.replace("/old-disk/", "//old-disk/")],
      ["a trailing slash", (f) => `${f.dir}/`],
      ["a dot component", (f) => `${f.dir}/./`.slice(0, -1)],
      ["a space", (f) => `${f.dir} x`],
      ["a colon", (f) => `${f.dir}:ro`],
      ["a comma", (f) => `${f.dir},x`],
      ["/etc", () => "/etc"],
      ["a path inside /etc", () => "/etc/ssl"],
      ["/var/lib/docker", () => "/var/lib/docker/volumes"],
      ["/", () => "/"],
      [
        "this server's own panel-dump",
        (f) => {
          for (const n of ["config"]) writeFileSync(join(f.root, "var/lib/hosting-panel/panel-dump", n), "x");
          for (const n of ["keys", "data", "snapshots", "index"]) mkdirSync(join(f.root, "var/lib/hosting-panel/panel-dump", n));
          return join(f.root, "var/lib/hosting-panel/panel-dump");
        },
      ],
      [
        "a symlink as the folder",
        (f) => {
          const l = join(f.d, "link");
          symlinkSync(f.dir, l);
          return l;
        },
      ],
      [
        "a symlink as a parent",
        (f) => {
          const l = join(f.d, "parent-link");
          symlinkSync(join(f.d, "old-disk"), l);
          return `${l}/local-repos/bkt_${"a".repeat(32)}/panel`;
        },
      ],
      ["a file", (f) => join(f.dir, "config")],
      [
        "a folder that is not a restic repository",
        (f) => {
          rmSync(join(f.dir, "snapshots"), { recursive: true });
        },
      ],
      [
        "a repository without config",
        (f) => {
          rmSync(join(f.dir, "config"));
        },
      ],
      [
        "a config that is a symlink",
        (f) => {
          rmSync(join(f.dir, "config"));
          symlinkSync("/etc/hostname", join(f.dir, "config"));
        },
      ],
      [
        "a repository folder that is a symlink",
        (f) => {
          rmSync(join(f.dir, "data"), { recursive: true });
          symlinkSync("/tmp", join(f.dir, "data"));
        },
      ],
      [
        "a world-writable folder",
        (f) => {
          chmodSync(f.dir, 0o777);
        },
      ],
      [
        "a world-writable config",
        (f) => {
          chmodSync(join(f.dir, "config"), 0o666);
        },
      ],
    ];
    for (const [label, make] of cases) {
      it(label, () => {
        const f = localFixture();
        const target = make(f) ?? f.dir;
        const r = f.run(["--local-repo", target, "--yes"]);
        expect(r.code, r.out).toBe(2);
        expect(r.out).toContain("--local-repo folder was refused");
        expect(r.out).toContain("Nothing on this server was changed");
        expect(r.calls).toEqual([]);
        expect(f.leftovers()).toEqual([]);
      });
    }
    it.skipIf(!existsSync("/usr/share") || process.getuid?.() === 0)("a folder owned by root", () => {
      const f = localFixture();
      const r = f.run(["--local-repo", "/usr/share", "--yes"]);
      expect(r.code).toBe(2);
      expect(r.calls).toEqual([]);
    });
  });

  it("(s) a folder that is missing says to mount the old disk and exits 1 without running anything", () => {
    const f = localFixture();
    for (const missing of [`${f.dir}-gone`, join(f.d, "not-mounted", "local-repos", "x", "panel")]) {
      const r = f.run(["--local-repo", missing, "--yes"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("Mount the old disk first");
      expect(r.calls).toEqual([]);
    }
  });

  it("(s) the local-repos folder of this server's own state is accepted (a reinstall on the same host)", () => {
    const f = fixture();
    const dir = join(f.root, "var/lib/hosting-panel/local-repos", `bkt_${"b".repeat(32)}`, "panel");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config"), "x");
    for (const n of ["keys", "data", "snapshots", "index"]) mkdirSync(join(dir, n));
    const r = f.run(["--local-repo", dir, "--yes"]);
    expect(r.code, r.out).toBe(0);
  });

  const LOCAL_MESSAGES: Record<string, string> = {
    "2": "absolute path without symlinks",
    "4": "panel folder of the target",
    "5": "backup.key",
    "6": "free space",
    "7": "Mount the old disk first",
    "8": "not safe to read",
    "1": "Fetching the copy failed",
  };
  for (const [rc, text] of Object.entries(LOCAL_MESSAGES)) {
    it(`(s) local fetch exit ${rc} ends with exit 1 and its own message`, () => {
      const f = localFixture();
      const r = f.runLocal([], { STUB_FETCH_RC: rc });
      expect(r.code).toBe(1);
      expect(r.out).toContain(text);
      expect(r.out).toContain("Nothing on this server was changed");
      for (const n of ["systemctl", "dropdb", "install"]) expect(named(r.calls, n)).toEqual([]);
      expect(f.leftovers()).toEqual([]);
    });
  }
  it("(s) exit 3 never gets the bucket message in local mode, and the seven local messages differ", () => {
    const outs = Object.keys(LOCAL_MESSAGES).map((rc) => localFixture().runLocal([], { STUB_FETCH_RC: rc }).out);
    expect(new Set(outs).size).toBe(outs.length);
    const three = localFixture().runLocal([], { STUB_FETCH_RC: "3" });
    expect(three.out).toContain("Fetching the copy failed");
    expect(three.out).not.toContain("bucket");
  });
  it("(s) the local messages differ from the S3 ones for the same exit", () => {
    for (const rc of ["2", "4"]) {
      expect(localFixture().runLocal([], { STUB_FETCH_RC: rc }).out).not.toBe(fixture().run(ARGS, { STUB_FETCH_RC: rc }).out);
    }
  });
});

describe("the fresh-server count on PostgreSQL", () => {
  it("(d) counts live application stacks, and only sites on a database older than them", async () => {
    // The root package does not depend on PGlite: load the database package's own copy.
    const require = createRequire(resolve(__dirname, "../../packages/database/package.json"));
    const { PGlite } = (await import(require.resolve("@electric-sql/pglite"))) as typeof import("@electric-sql/pglite");
    const db = new PGlite();
    try {
      const count = async () => (await db.query<unknown[]>(COUNT_SQL, [], { rowMode: "array" })).rows[0]?.map(Number);
      await db.exec("CREATE TABLE public.sites (id text); INSERT INTO public.sites VALUES ('s1'), ('s2');");
      expect(await count()).toEqual([2, 0]);
      await db.exec("DELETE FROM public.sites; CREATE TABLE public.app_stacks (id text, deleted_at timestamptz);");
      await db.exec("INSERT INTO public.app_stacks VALUES ('a', NULL), ('b', now()), ('c', NULL);");
      expect(await count()).toEqual([0, 2]);
    } finally {
      await db.close();
    }
  });
});
