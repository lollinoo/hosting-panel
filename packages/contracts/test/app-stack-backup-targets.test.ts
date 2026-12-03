import { describe, expect, it } from "vitest";
import {
  APP_AUDIT_ACTIONS,
  AppStackBackupTargetsDtoSchema,
  SetAppStackBackupTargetsInputSchema,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
} from "../src/index.js";

// The destinations a server administrator chose for one application (ADR-0038 K14, issue #62): ids and nothing else.
const ONE = `bkt_${"1".repeat(32)}`;
const TWO = `bkt_${"2".repeat(32)}`;
const THREE = `bkt_${"3".repeat(32)}`;

describe("the backup destinations of one application (#62)", () => {
  it("a choice is one or two distinct destination ids, or null for the destinations of the default policy", () => {
    for (const targetIds of [[ONE], [ONE, TWO], [TWO, ONE], null]) {
      expect(SetAppStackBackupTargetsInputSchema.parse({ targetIds })).toEqual({ targetIds });
      expect(AppStackBackupTargetsDtoSchema.parse({ targetIds })).toEqual({ targetIds });
    }
  });

  it("refuses an empty list, a third destination, a repeated one, a name, no field at all and any other field", () => {
    const bad: unknown[] = [
      {},
      { targetIds: [] },
      { targetIds: [ONE, TWO, THREE] },
      { targetIds: [ONE, ONE] },
      { targetIds: ["local"] },
      { targetIds: [`bkt_${"G".repeat(32)}`] },
      { targetIds: "all" },
      { targetIds: undefined },
      { targetIds: [ONE], retentionDays: 30 },
      { targetIds: [ONE], name: "Remote" },
      null,
      [],
    ];
    for (const input of bad) {
      expect(SetAppStackBackupTargetsInputSchema.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });

  it("the answer is ids only: no name, path, bucket or secret key can be part of it", () => {
    expect(AppStackBackupTargetsDtoSchema.safeParse({ targetIds: [ONE], name: "Remote" }).success).toBe(false);
    expect(AppStackBackupTargetsDtoSchema.safeParse({ targetIds: [ONE, TWO, THREE] }).success).toBe(false);
    const dto = AppStackBackupTargetsDtoSchema.parse({ targetIds: [ONE, TWO] });
    expect([findPlaintextSecretKeys(dto), findForbiddenPublicDtoKeys(dto), findPemValues(dto)]).toEqual([[], [], []]);
  });

  it("names the audit row of a change", () => {
    expect(APP_AUDIT_ACTIONS.backupTargetsChange).toBe("app_stack.backup_targets.update");
  });
});
