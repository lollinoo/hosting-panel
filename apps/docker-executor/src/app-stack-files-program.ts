import { z } from "zod";
import { buildSiteFilesProgram, type SiteFilesProgramSpec } from "./site-files-program.js";

/**
 * The program of the files of an application's volume (ADR-0045): the site files core with no protected path, the
 * volume at /files, and one more op, `owner`, which tells the uid and gid of the volume's top folder. It reaches the
 * helper in the exec argv, as `php -r <program>` without the open tag, so the helper mounts nothing of the host. The
 * request stays on stdin, as for sites.
 */
export const APP_STACK_FILES_ROOT = "/files";
/** The kernel refuses one argument of an exec of 128 KiB or more (MAX_ARG_STRLEN). */
export const APP_STACK_FILES_PROGRAM_MAX_BYTES = 128 * 1024;

const OWNER_FUNCTION = String.raw`function hp_app_owner(string $root): array {
    clearstatcache();
    $st = @lstat($root);
    if ($st === false) {
        hp_fail('NOT_FOUND', 'not_found');
    }
    return array('uid' => (int)$st['uid'], 'gid' => (int)$st['gid']);
}`;

const OWNER_DISPATCH = String.raw`} elseif ($op === 'owner') {
    hp_ok(hp_app_owner($root));`;

const APP_STACK_FILES_SPEC: SiteFilesProgramSpec = {
  files: { protectedPaths: [], programFunctions: OWNER_FUNCTION, programDispatch: OWNER_DISPATCH },
  def: { files: { mountPath: APP_STACK_FILES_ROOT } },
};

const OPEN_TAG = "<?php\n";

/** The answer of the `owner` op. A uid or gid is below 2^32 - 1 (the last one means "no change"). */
export const AppStackFilesOwnerResultSchema = z
  .object({ uid: z.number().int().min(0).max(4_294_967_294), gid: z.number().int().min(0).max(4_294_967_294) })
  .strict();
export type AppStackFilesOwnerResult = z.infer<typeof AppStackFilesOwnerResultSchema>;

/** The program as `php -r` takes it: no open tag. */
export function buildAppStackFilesProgram(): string {
  const full = buildSiteFilesProgram(APP_STACK_FILES_SPEC);
  if (!full.startsWith(OPEN_TAG)) throw new Error("The files program does not start with its open tag");
  return full.slice(OPEN_TAG.length);
}

/** The exec Cmd of every op of an application's files helper: `php <flags> -r <program>`. */
export function buildAppStackFilesProgramArgv(phpFlags: readonly string[] = []): string[] {
  const program = buildAppStackFilesProgram();
  if (Buffer.byteLength(program, "utf8") >= APP_STACK_FILES_PROGRAM_MAX_BYTES) {
    throw new Error("The files program is too large for one argument");
  }
  return ["php", ...phpFlags, "-r", program];
}
