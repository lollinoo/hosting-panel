import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SITE_FILE_CORE_ERROR_REASONS, SITE_FILE_CORE_REASON_CODES, SITE_FILES_RESULT_SCHEMAS } from "@hosting-panel/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_STACK_FILES_PROGRAM_MAX_BYTES,
  APP_STACK_FILES_ROOT,
  AppStackFilesOwnerResultSchema,
  buildAppStackFilesProgram,
  buildAppStackFilesProgramArgv,
} from "../src/app-stack-files-program.js";
import { SITE_FILES_PROGRAM } from "../src/site-types/index.js";

// ADR-0045: the program of an application's files goes in the exec argv (`php -r`), never through a host bind.

const hasPhp = spawnSync("php", ["--version"]).status === 0;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hp-app-files-prog-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// The site program, byte for byte: the application's builder shares its core and changed none of it. The hash moves
// with the core (#362: the list and the archive walk leave out a name with a control character; #419: the sweep
// removes only the two staging names the core writes), as does fixtures/site-type-pins/files-program.php.
const SITE_PROGRAM_SHA256 = "ebf4fd87af4a04ea182565836fc442de6776663c8b01947424520a68707bc366";

describe("application files program: the argv", () => {
  const argv = buildAppStackFilesProgramArgv();
  const program = buildAppStackFilesProgram();

  it("is `php -r` with the program as its only argument and no open tag", () => {
    expect(argv).toHaveLength(3);
    expect(argv[0]).toBe("php");
    expect(argv[1]).toBe("-r");
    expect(argv[2]).toBe(program);
    expect(program.startsWith("<?php")).toBe(false);
    expect(program.trimStart().startsWith("declare(strict_types=1);")).toBe(true);
    // Nothing that would leave PHP mode or name a file or a path of the script.
    for (const token of ["?>", "<?", "__FILE__", "__DIR__", "$argv", "$_SERVER", "__halt_compiler"]) {
      expect(program.includes(token), token).toBe(false);
    }
  });

  it("is under the 128 KiB of one argument the kernel allows", () => {
    expect(APP_STACK_FILES_PROGRAM_MAX_BYTES).toBe(128 * 1024);
    expect(Buffer.byteLength(program, "utf8")).toBeLessThan(APP_STACK_FILES_PROGRAM_MAX_BYTES);
    expect(program.includes("\0")).toBe(false);
  });

  it("works on /files, protects no path of a site and adds the owner op to the core's", () => {
    expect(APP_STACK_FILES_ROOT).toBe("/files");
    expect(program).toContain("$rawRoot = ($envRoot !== false && $envRoot !== '') ? $envRoot : '/files';");
    expect(program).toContain("$protected = array();");
    expect(program).not.toContain("hp-mail.php");
    expect(program).not.toContain("import.");
    expect(program).toContain("$op === 'owner'");
    for (const op of ["list", "read", "write", "mkdir", "move", "delete"]) expect(program).toContain(`$op === '${op}'`);
  });

  it("sweeps only the two staging names the core writes, not any .htpanel-* name (#419)", () => {
    const start = program.indexOf("function hp_op_sweep(");
    const sweep = program.slice(start, program.indexOf("return array('removed' => $removed);", start));
    expect(start).toBeGreaterThan(0);
    expect(sweep).toContain("hp_sweep_own_name($name)");
    expect(program).toContain(String.raw`preg_match('/^\.htpanel-upload-[A-Za-z0-9_-]{16,64}\.part$/D', $name) === 1`);
    expect(program).toContain(String.raw`preg_match('/^\.htpanel-archive-[0-9a-f]{16}\.part$/D', $name) === 1`);
    expect(sweep).not.toContain("strncmp($name, '.htpanel-', 9)");
  });

  it("is the site core with one more branch: the site program is byte for byte what it was", () => {
    expect(createHash("sha256").update(SITE_FILES_PROGRAM).digest("hex")).toBe(SITE_PROGRAM_SHA256);
  });

  it("reads the same on every call", () => {
    expect(buildAppStackFilesProgram()).toBe(program);
  });
});

describe("application files program: the owner answer", () => {
  it("is two whole numbers and nothing else", () => {
    expect(AppStackFilesOwnerResultSchema.parse({ uid: 0, gid: 0 })).toEqual({ uid: 0, gid: 0 });
    expect(AppStackFilesOwnerResultSchema.parse({ uid: 33, gid: 33 })).toEqual({ uid: 33, gid: 33 });
    for (const bad of [{ uid: -1, gid: 0 }, { uid: 0.5, gid: 0 }, { uid: 0 }, { uid: "0", gid: 0 }, { uid: 4294967295, gid: 0 }, { uid: 0, gid: 0, mode: 1 }]) {
      expect(AppStackFilesOwnerResultSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe.skipIf(!hasPhp)("application files program under php -r", () => {
  interface Reply { readonly ok: boolean; readonly result?: unknown; readonly code?: string; readonly reason?: string }
  const run = (root: string, request: Record<string, unknown>): Reply => {
    const [bin, ...args] = buildAppStackFilesProgramArgv();
    const res = spawnSync(bin ?? "php", ["-d", "memory_limit=256M", "-d", "display_errors=stderr", ...args], {
      input: JSON.stringify(request),
      env: { ...process.env, HP_FILES_ROOT: root },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.status !== 0) throw new Error(`php exited ${String(res.status)}: ${res.stdout} ${res.stderr}`);
    return JSON.parse(res.stdout) as Reply;
  };

  it("lists, writes, reads, makes a folder, moves and deletes in the root it is given", async () => {
    const root = await tempDir();
    const mk = run(root, { op: "mkdir", path: "conf" });
    expect(mk.ok).toBe(true);
    const wr = run(root, { op: "write", path: "conf/a.txt", uploadId: "up_0123456789abcdef", offset: 0, dataBase64: Buffer.from("hello").toString("base64"), final: true, overwrite: false });
    expect(wr.ok).toBe(true);
    expect(await readFile(path.join(root, "conf/a.txt"), "utf8")).toBe("hello");
    const ls = run(root, { op: "list", path: "conf" });
    expect(SITE_FILES_RESULT_SCHEMAS.list.parse(ls.result).entries.map((e) => e.name)).toEqual(["a.txt"]);
    const rd = run(root, { op: "read", path: "conf/a.txt", offset: 0, length: 100 });
    expect(Buffer.from((rd.result as { dataBase64: string }).dataBase64, "base64").toString()).toBe("hello");
    expect(run(root, { op: "move", from: "conf/a.txt", to: "conf/b.txt" }).ok).toBe(true);
    expect(run(root, { op: "delete", paths: ["conf/b.txt"] }).ok).toBe(true);
    expect(SITE_FILES_RESULT_SCHEMAS.list.parse(run(root, { op: "list", path: "conf" }).result).entries).toEqual([]);
  });

  it("lists no name with a control character, and a folder that holds one still goes whole", async () => {
    const root = await tempDir();
    await mkdir(path.join(root, "conf"));
    await writeFile(path.join(root, "conf", "a.txt"), "a");
    for (const name of ["tab\there.txt", "new\nline.txt", "del\x7fchar.txt"]) {
      await writeFile(path.join(root, name), "odd");
      await writeFile(path.join(root, "conf", name), "odd");
    }
    const names = (p: string): string[] => SITE_FILES_RESULT_SCHEMAS.list.parse(run(root, { op: "list", path: p }).result).entries.map((e) => e.name);
    expect(names("")).toEqual(["conf"]);
    expect(names("conf")).toEqual(["a.txt"]);
    expect(run(root, { op: "stat", path: "tab\there.txt" }).ok).toBe(false);
    expect(run(root, { op: "delete", paths: ["conf"] }).ok).toBe(true);
    expect((await readdir(root)).length).toBe(3);
    await expect(lstat(path.join(root, "conf"))).rejects.toThrow();
  });

  it("protects no path that a site would", async () => {
    const root = await tempDir();
    await mkdir(path.join(root, "wp-content/mu-plugins"), { recursive: true });
    await writeFile(path.join(root, "wp-content/mu-plugins/hp-mail.php"), "x");
    expect(run(root, { op: "delete", paths: ["wp-content/mu-plugins/hp-mail.php"] }).ok).toBe(true);
  });

  it("refuses a path that leaves the root", async () => {
    const root = await tempDir();
    for (const p of ["../x", "a/../../x", "/etc/passwd", "a//b/..", ".htpanel-x"]) {
      const reply = run(root, { op: "read", path: p, offset: 0, length: 10 });
      expect(reply.ok, p).toBe(false);
      expect(SITE_FILE_CORE_ERROR_REASONS).toContain(reply.reason);
      expect(reply.code).toBe(SITE_FILE_CORE_REASON_CODES[reply.reason as keyof typeof SITE_FILE_CORE_REASON_CODES]);
    }
  });

  it("does not follow a link that points outside the root", async () => {
    const outside = await tempDir();
    await writeFile(path.join(outside, "secret.txt"), "secret");
    const root = await tempDir();
    await symlink(outside, path.join(root, "out"));
    await symlink(path.join(outside, "secret.txt"), path.join(root, "secret-link"));
    for (const request of [
      { op: "list", path: "out" },
      { op: "read", path: "out/secret.txt", offset: 0, length: 10 },
      { op: "read", path: "secret-link", offset: 0, length: 10 },
      { op: "write", path: "out/new.txt", uploadId: "up_0123456789abcdef", offset: 0, dataBase64: "aGk=", final: true, overwrite: false },
      { op: "mkdir", path: "out/dir" },
    ]) {
      const reply = run(root, request);
      expect(reply.ok, JSON.stringify(request)).toBe(false);
    }
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("secret");
    expect(run(root, { op: "delete", paths: ["secret-link"] }).ok).toBe(true);
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("secret");
  });

  it("answers the owner of the root folder", async () => {
    const root = await tempDir();
    const reply = run(root, { op: "owner" });
    expect(reply.ok).toBe(true);
    const owner = AppStackFilesOwnerResultSchema.parse(reply.result);
    expect(owner).toEqual({ uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 });
  });

  it("a sweep removes an old upload part but leaves an old .htpanel-* file of the application (#419)", async () => {
    const root = await tempDir();
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    const fresh = new Date(Date.now() - 2 * 3600 * 1000);
    const part = path.join(root, ".htpanel-upload-0123456789abcdefAB_-.part");
    const archive = path.join(root, ".htpanel-archive-00ff00ff00ff00ff.part");
    const notes = path.join(root, ".htpanel-notes.txt");
    const freshPart = path.join(root, ".htpanel-upload-freshAAAAAAAAAAAAA.part");
    for (const f of [part, archive, notes, freshPart]) await writeFile(f, path.basename(f));
    for (const f of [part, archive, notes]) await utimes(f, old, old);
    await utimes(freshPart, fresh, fresh);
    const reply = run(root, { op: "sweep" });
    expect(reply.ok).toBe(true);
    expect(reply.result).toEqual({ removed: 2 });
    await expect(lstat(part)).rejects.toThrow();
    await expect(lstat(archive)).rejects.toThrow();
    expect(await readFile(notes, "utf8")).toBe(".htpanel-notes.txt");
    expect(await readFile(freshPart, "utf8")).toBe(path.basename(freshPart));
  });

  it("refuses an op it does not know", async () => {
    const root = await tempDir();
    const [bin, ...args] = buildAppStackFilesProgramArgv();
    const res = spawnSync(bin ?? "php", args, { input: JSON.stringify({ op: "import.put" }), env: { ...process.env, HP_FILES_ROOT: root }, encoding: "utf8" });
    expect(res.status).toBe(1);
  });
});
