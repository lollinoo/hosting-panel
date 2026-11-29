import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  APP_STACK_ID_PATTERN,
  APP_STACK_RESTORE_JOB_ID_PATTERN,
  BACKUP_FAILURE_CLASSES,
  type BackupJobStatus,
} from "@hosting-panel/contracts";
import { ExecutorCodedError, assertContainedPath } from "./traefik-config.js";

/**
 * The end of an application's write-back job, kept on disk so it survives a restart of the executor (ADR-0038 K6).
 * The directory is its own: the sweep of the notes of site restores never reads it. A note is a record of how a job
 * ended, never a proof of a safety copy (K5): the write-back check reads the memory of the process only.
 */
export const AppStackRestoreNoteSchema = z
  .object({
    v: z.literal(1),
    jobId: z.string().regex(APP_STACK_RESTORE_JOB_ID_PATTERN),
    stackId: z.string().regex(APP_STACK_ID_PATTERN),
    state: z.enum(["succeeded", "failed"]),
    failure: z.enum(BACKUP_FAILURE_CLASSES).nullable(),
    wroteNothing: z.literal(true).optional(),
    endedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((note, ctx) => {
    if ((note.state === "succeeded") !== (note.failure === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A failure class belongs to a failed job", path: ["failure"] });
    }
    if (note.wroteNothing && note.state !== "failed") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only a failed job wrote nothing", path: ["wroteNothing"] });
    }
  });
export type AppStackRestoreNote = z.infer<typeof AppStackRestoreNoteSchema>;

const JOB_ID_SOURCE = APP_STACK_RESTORE_JOB_ID_PATTERN.source.slice(1, -1);
const NOTE_FILE_PATTERN = new RegExp(`^(${JOB_ID_SOURCE})\\.json$`);
const TEMP_FILE_PATTERN = new RegExp(`^${JOB_ID_SOURCE}\\.[0-9]+\\.[0-9a-f]+\\.tmp$`);

function assertJobId(jobId: string): void {
  if (!APP_STACK_RESTORE_JOB_ID_PATTERN.test(jobId)) {
    throw new ExecutorCodedError("Invalid application restore jobId", "VALIDATION_ERROR");
  }
}

/** Writes the note atomically: a temporary file, fsync, rename, fsync of the folder. */
export async function writeAppStackRestoreNote(dir: string, note: AppStackRestoreNote): Promise<void> {
  const parsed = AppStackRestoreNoteSchema.safeParse(note);
  if (!parsed.success) throw new ExecutorCodedError("Invalid application restore note", "VALIDATION_ERROR");
  const { jobId } = parsed.data;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const notePath = assertContainedPath(dir, path.join(dir, `${jobId}.json`));
  const tmpPath = assertContainedPath(dir, path.join(dir, `${jobId}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`));
  const fh = await open(tmpPath, "wx", 0o600);
  try {
    await fh.writeFile(JSON.stringify(parsed.data), "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmpPath, notePath);
  const folder = await open(dir, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/** The note of a job, null when there is none; a note that is not a regular file or does not parse throws. */
export async function readAppStackRestoreNote(dir: string, jobId: string): Promise<AppStackRestoreNote | null> {
  assertJobId(jobId);
  const notePath = assertContainedPath(dir, path.join(dir, `${jobId}.json`));
  const st = await lstat(notePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  });
  if (st === null) return null;
  if (st.isSymbolicLink() || !st.isFile()) throw new ExecutorCodedError("Note must be a regular file", "HOST_POLICY_DENIED");
  const fh = await open(notePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let raw: string;
  try {
    raw = await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ExecutorCodedError("Corrupt application restore note", "VALIDATION_ERROR");
  }
  const parsed = AppStackRestoreNoteSchema.safeParse(json);
  if (!parsed.success || parsed.data.jobId !== jobId) {
    throw new ExecutorCodedError("Invalid application restore note", "VALIDATION_ERROR");
  }
  return parsed.data;
}

/** What a note says of its job, for the status action: a note that is gone, old or not readable says nothing. */
export async function appStackRestoreNoteStatus(
  dir: string,
  jobId: string,
  nowMs: number,
  ttlMs: number,
): Promise<BackupJobStatus | null> {
  if (!APP_STACK_RESTORE_JOB_ID_PATTERN.test(jobId)) return null;
  try {
    const note = await readAppStackRestoreNote(dir, jobId);
    if (note === null || nowMs - Date.parse(note.endedAt) > ttlMs) return null;
    return {
      jobId: note.jobId,
      state: note.state,
      failure: note.failure,
      snapshot: null,
      ...(note.wroteNothing ? { wroteNothing: true as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Removes the notes older than the time a status lives in memory, and the temporary files a crash left. Only the files
 * of its own name pattern are touched. A note that does not parse goes by the age of the file.
 */
export async function sweepAppStackRestoreNotes(
  dir: string,
  nowMs: number,
  ttlMs: number,
  onFailure: (err: unknown) => void,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    const jobId = NOTE_FILE_PATTERN.exec(name)?.[1];
    if (jobId === undefined && !TEMP_FILE_PATTERN.test(name)) continue;
    try {
      const file = assertContainedPath(dir, path.join(dir, name));
      const note = jobId === undefined ? null : await readAppStackRestoreNote(dir, jobId).catch(() => null);
      const endedMs = note === null ? (await lstat(file)).mtimeMs : Date.parse(note.endedAt);
      if (nowMs - endedMs > ttlMs) await unlink(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") onFailure(err);
    }
  }
}
