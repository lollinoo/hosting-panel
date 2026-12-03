import { and, eq, sql, users, type DatabaseClient } from "@hosting-panel/database";

export const MAX_FAILURES = 5;
export const LOCK_MS = 15 * 60_000;

/** What a password reset by mail sets: zero wrong passwords, no lock unless 5 TOTP attempts were counted (under a lock, any try with a code). */
export const passwordResetLockFields = {
  failedLoginCount: 0,
  lockedUntil: sql`CASE WHEN ${users.totpFailedCount} >= ${MAX_FAILURES} THEN ${users.lockedUntil} ELSE NULL END`,
};

/** What `reserveTotpAttempt` wrote: the count, and the lock the row had just before that same statement. */
export type TotpReservation = { count: number; lockBefore: Date | null };

/**
 * What a right code writes: no wrong code counted. A count of 5 means this request's own reserve set the lock (a lock
 * from wrong passwords is lifted to 15 minutes with it): the account gets back the lock it had just before that reserve,
 * if that is still in the future. Any other count leaves the lock alone, so a lock a parallel request set stays.
 */
export function rightCodeFields(reserved: TotpReservation): { totpFailedCount: number; lockedUntil?: Date | null } {
  if (reserved.count < MAX_FAILURES) return { totpFailedCount: 0 };
  const { lockBefore } = reserved;
  return { totpFailedCount: 0, lockedUntil: lockBefore !== null && lockBefore.getTime() > Date.now() ? lockBefore : null };
}

/**
 * One atomic statement, only while unlocked: count the attempt; the 5th locks for 15 minutes
 * and resets the counter. Returns false (no row) when the account is locked.
 */
export async function reservePasswordAttempt(db: DatabaseClient["db"], userId: string): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const lockIso = new Date(Date.now() + LOCK_MS).toISOString();
  const next = sql`${users.failedLoginCount} + 1`;
  const rows = await db
    .update(users)
    .set({
      failedLoginCount: sql`CASE WHEN ${next} >= ${MAX_FAILURES} THEN 0 ELSE ${next} END`,
      lockedUntil: sql`CASE WHEN ${next} >= ${MAX_FAILURES} THEN ${lockIso}::timestamptz ELSE ${users.lockedUntil} END`,
      // Runs only while unlocked, so a TOTP count >= 5 is left over from an expired TOTP lock;
      // clear it when locking, or it would refuse the bypass of this password-caused lock.
      totpFailedCount: sql`CASE WHEN ${next} >= ${MAX_FAILURES} AND ${users.totpFailedCount} >= ${MAX_FAILURES} THEN 0 ELSE ${users.totpFailedCount} END`,
    })
    .where(
      and(
        eq(users.id, userId),
        sql`(${users.lockedUntil} IS NULL OR ${users.lockedUntil} <= ${nowIso}::timestamptz)`,
      ),
    )
    .returning({ id: users.id });
  return rows.length > 0;
}

/**
 * Separate TOTP counter, counted even under a password-caused lock. After a TOTP lock has
 * passed it starts fresh; the 5th guess locks for 15 minutes. Returns the count it wrote (1 to 5) and the lock the
 * row had just before this statement (read in it, with the row locked), or null (no row) while a TOTP-caused lock is
 * active, so at most 5 codes are ever verified per lock window.
 */
export async function reserveTotpAttempt(db: DatabaseClient["db"], userId: string): Promise<TotpReservation | null> {
  const nowIso = new Date().toISOString();
  const lockIso = new Date(Date.now() + LOCK_MS).toISOString();
  const expired = sql`(${users.lockedUntil} IS NULL OR ${users.lockedUntil} <= ${nowIso}::timestamptz)`;
  const next = sql`CASE WHEN ${expired} AND ${users.totpFailedCount} >= ${MAX_FAILURES} THEN 1 ELSE ${users.totpFailedCount} + 1 END`;
  // RETURNING gives the new row, so the old lock is read by a locked select in the same statement.
  const prev = db.$with("prev").as(
    db
      .select({ id: users.id, lockBefore: sql`${users.lockedUntil}`.mapWith(users.lockedUntil).as("lock_before") })
      .from(users)
      .where(eq(users.id, userId))
      .for("update"),
  );
  const rows = await db
    .with(prev)
    .update(users)
    .set({
      totpFailedCount: next,
      lockedUntil: sql`CASE WHEN ${next} >= ${MAX_FAILURES} THEN GREATEST(${users.lockedUntil}, ${lockIso}::timestamptz) ELSE ${users.lockedUntil} END`,
    })
    .from(prev)
    .where(and(eq(users.id, prev.id), sql`(${expired} OR ${users.totpFailedCount} < ${MAX_FAILURES})`))
    .returning({ count: users.totpFailedCount, lockBefore: prev.lockBefore });
  const row = rows[0];
  return row ? { count: row.count, lockBefore: row.lockBefore } : null;
}
