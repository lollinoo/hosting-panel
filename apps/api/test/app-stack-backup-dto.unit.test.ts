import { describe, expect, it } from "vitest";
import { AppStackBackupDtoSchema } from "@hosting-panel/contracts";
import type { AppStackBackupCopyRow, AppStackBackupRow } from "@hosting-panel/database";
import { appStackBackupDto } from "../src/app-stacks/app-stack-dto.js";

// Issue #268 (ADR-0038 K5): a restore writes only the volumes that are in the backup and in the application today. The
// backup row says which of today's data it lacks, so the page can tell the customer that those stay as they are.
const SNAP = "a".repeat(64);
const NOW = new Date("2026-11-23T10:00:00Z");

const row = (volumeKeys: string[]): AppStackBackupRow =>
  ({
    id: "sbak_0123456789abcdef01234567",
    kind: "manual",
    status: "succeeded",
    problem: null,
    sizeBytes: 1024,
    volumeKeys,
    startedAt: NOW,
    finishedAt: NOW,
    restoreStatus: null,
    restoreProblem: null,
    restoredAt: null,
    incompleteData: false,
  }) as AppStackBackupRow;
const copies = [{ priority: 1, status: "succeeded", problem: null, snapshotId: SNAP }] as AppStackBackupCopyRow[];
const dto = (volumeKeys: string[], present: string[]) => appStackBackupDto(row(volumeKeys), copies, new Set(present));

describe("a backup that lacks data the application has now (#268)", () => {
  it("is marked when a volume of today is not in the backup, and the rest of the row is as it was", () => {
    const made = dto(["data"], ["data", "uploads"]);
    expect(made.lacksCurrentData).toBe(true);
    // It still restores: `data` is in both.
    expect(made.restorable).toBe(true);
    expect(AppStackBackupDtoSchema.parse(made)).toEqual(made);
    // Two volumes missing are one fact, and so is every volume missing but none shared: that backup cannot be restored.
    expect(dto(["data"], ["data", "uploads", "cache"]).lacksCurrentData).toBe(true);
    const nothingShared = dto(["old"], ["data"]);
    expect(nothingShared.lacksCurrentData).toBe(true);
    expect(nothingShared.restorable).toBe(false);
  });

  it("is not marked when the backup holds every volume the application has", () => {
    expect(dto(["data", "uploads"], ["data", "uploads"]).lacksCurrentData).toBe(false);
    expect(dto(["uploads", "data"], ["data", "uploads"]).lacksCurrentData).toBe(false);
  });

  it("is not marked for a volume the backup holds and the application no longer has", () => {
    expect(dto(["data", "removed"], ["data"]).lacksCurrentData).toBe(false);
    expect(dto(["data"], []).lacksCurrentData).toBe(false);
  });

  it("names no volume: the DTO carries the keys it always carried and one boolean more", () => {
    const made = dto(["data"], ["data", "secret-volume-name"]);
    expect(JSON.stringify(made)).not.toContain("secret-volume-name");
    expect(typeof made.lacksCurrentData).toBe("boolean");
  });
});
