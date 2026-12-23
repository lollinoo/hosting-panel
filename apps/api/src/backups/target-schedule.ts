import { dueBackupDay } from "@hosting-panel/contracts";
import {
  and, backupTargets, eq, inArray, isNotNull, isNull,
  type DatabaseExecutor, type EffectiveTarget,
} from "@hosting-panel/database";

export interface TargetSlot {
  targetId: string;
  day: string;
  after: string | null;
}

/** Progress is committed with the operation. Null after a completed pass seals that local day. */
export async function dueSlots(db: DatabaseExecutor, now: Date, lane: "appProgress" | "siteProgress"): Promise<TargetSlot[]> {
  const rows = await db.select({ id: backupTargets.id, calendar: backupTargets.calendar, cursor: backupTargets[lane] })
    .from(backupTargets)
    .where(and(eq(backupTargets.enabled, true), isNull(backupTargets.archivedAt), isNotNull(backupTargets.calendar)))
    .orderBy(backupTargets.id);
  return rows.flatMap(({ id, calendar, cursor }) => {
    const day = calendar && dueBackupDay(calendar, now);
    if (!day || (cursor && (cursor.day > day || (cursor.day === day && cursor.after === null)))) return [];
    return [{ targetId: id, day, after: cursor?.day === day ? cursor.after : null }];
  });
}

/** Preserve the effective policy's priority and mandatory flag while selecting the current slot. */
export async function scheduledTargets(db: DatabaseExecutor, targets: EffectiveTarget[], slot?: TargetSlot) {
  if (slot) return targets.filter((t) => t.targetId === slot.targetId);
  if (!targets.length) return [];
  const inherited = await db.select({ id: backupTargets.id }).from(backupTargets)
    .where(and(inArray(backupTargets.id, targets.map((t) => t.targetId)), isNull(backupTargets.calendar)));
  return targets.filter((t) => inherited.some((row) => row.id === t.targetId));
}

export async function targetRetention(db: DatabaseExecutor, targetId: string, fallback: number) {
  const [target] = await db.select({ days: backupTargets.retentionDays }).from(backupTargets)
    .where(eq(backupTargets.id, targetId));
  return target?.days ?? fallback;
}
