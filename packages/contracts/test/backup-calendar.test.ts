import { expect, it } from "vitest";
import { backupQuotaLevel, dueBackupDay, BackupScheduleInputSchema } from "../src/index.js";

it("handles short months and repeats a single local day through the DST fold", () => {
  const slot = { frequency: "weekly", time: "02:30", day: 7, timeZone: "Europe/Rome" } as const;
  expect(dueBackupDay(slot, new Date("2026-10-25T00:29Z"))).toBeNull();
  for (const hour of ["00", "01"]) expect(dueBackupDay(slot, new Date(`2026-10-25T${hour}:30Z`))).toBe("2026-10-25");
  expect(dueBackupDay({ ...slot, frequency: "monthly", day: 31 }, new Date("2026-02-28T04:30Z"))).toBe("2026-02-28");
  expect(BackupScheduleInputSchema.safeParse({ calendar: { ...slot, day: 8 }, retentionDays: 1 }).success).toBe(false);
});

it("escalates known capacity at 80 and 95 percent", () => {
  expect([null, 21, 20, 6, 5, 0].map((n) => backupQuotaLevel(n, 100))).toEqual([null, null, 80, 80, 95, 95]);
});
