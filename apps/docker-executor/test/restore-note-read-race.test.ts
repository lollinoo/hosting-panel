import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The note is removed after the reader's check and before its open, as a clean-up that ends meanwhile does (#358).
const race = vi.hoisted(() => ({ removeBeforeOpen: null as string | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      if (race.removeBeforeOpen !== null && String(args[0]) === race.removeBeforeOpen) {
        race.removeBeforeOpen = null;
        await actual.unlink(String(args[0]));
      }
      return actual.open(...args);
    },
  };
});

const { readRestoreNote, writeRestoreNote } = await import("../src/restore-jobs.js");

const JOB_ID = "op_0123456789abcdef0123456789abcdef";
const SITE_ID = "site_ab12cd34ef56";
const tempDirs: string[] = [];

afterEach(() => {
  race.removeBeforeOpen = null;
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("readRestoreNote and a note removed while it is read (#358)", () => {
  it("reads a note removed between its check and its open as gone", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "hp-restore-note-race-"));
    tempDirs.push(root);
    const restoresDir = path.join(root, "restores");
    await mkdir(restoresDir, { recursive: true, mode: 0o700 });
    await writeRestoreNote(restoresDir, { v: 1, jobId: JOB_ID, siteId: SITE_ID, serviceInstanceId: SITE_ID, stage: "prepare" });

    race.removeBeforeOpen = path.join(restoresDir, `${JOB_ID}.json`);
    expect(await readRestoreNote(restoresDir, JOB_ID)).toBeNull();
    expect(race.removeBeforeOpen).toBeNull();
  });

  it("still reads a note that stays", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "hp-restore-note-race-"));
    tempDirs.push(root);
    const restoresDir = path.join(root, "restores");
    await mkdir(restoresDir, { recursive: true, mode: 0o700 });
    await writeRestoreNote(restoresDir, { v: 1, jobId: JOB_ID, siteId: SITE_ID, serviceInstanceId: SITE_ID, stage: "prepare" });

    expect(await readRestoreNote(restoresDir, JOB_ID)).toMatchObject({ jobId: JOB_ID, stage: "prepare" });
    await unlink(path.join(restoresDir, `${JOB_ID}.json`));
    expect(await readRestoreNote(restoresDir, JOB_ID)).toBeNull();
  });
});
