import { randomUUID } from "node:crypto";
import type { BackupProblem } from "@hosting-panel/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "./client.js";

type Lane = "site" | "panel" | "stack";
interface Claim { copyId: string; jobId: string; snapshotId: string; attempt: number; poll: boolean }

export async function beginBackupStage(db: DatabaseExecutor, copyId: string, lane: Lane, operationId: string) {
  await db.execute(sql`INSERT INTO backup_transfers(copy_id,lane,operation_id) VALUES (${copyId},${lane},${operationId})`);
}

export async function hasBackupStage(db: DatabaseExecutor, copyId: string) {
  return (await db.execute(sql`SELECT 1 FROM backup_transfers WHERE copy_id=${copyId}`)).rows.length > 0;
}

export async function finishBackupStage(db: DatabaseExecutor, copyId: string, snapshotId: string | null) {
  if (snapshotId === null) {
    await db.execute(sql`DELETE FROM backup_transfers WHERE copy_id=${copyId} AND snapshot_id IS NULL`);
    return;
  }
  await db.execute(sql`UPDATE backup_transfers SET snapshot_id=${snapshotId} WHERE copy_id=${copyId} AND snapshot_id IS NULL`);
}

/** Persist the attempt before IPC. A lost response only allows status reads. */
export async function claimBackupTransfer(db: DatabaseExecutor, lane: Lane, now: Date, copyId?: string): Promise<Claim | null> {
  const result = await db.execute(sql`WITH next AS (
    SELECT t.copy_id, t.job_id IS NOT NULL AS poll FROM backup_transfers t
    JOIN operations o ON t.operation_id=o.id
    WHERE t.lane=${lane} AND t.due_at<=${now.toISOString()} AND t.snapshot_id IS NOT NULL
      AND ${copyId ? sql`t.copy_id=${copyId} AND o.status NOT IN ('succeeded','failed','cancelled')` : sql`o.status IN ('succeeded','failed')`}
    ORDER BY t.due_at, t.copy_id LIMIT 1 FOR UPDATE OF t SKIP LOCKED)
    UPDATE backup_transfers t SET job_id=coalesce(t.job_id,${"op_" + randomUUID().replaceAll("-", "")}),
      due_at=${now.toISOString()}::timestamptz + interval '30 seconds'
    FROM next WHERE t.copy_id=next.copy_id
    RETURNING t.copy_id AS "copyId", t.job_id AS "jobId", t.snapshot_id AS "snapshotId", t.attempt, next.poll`);
  return (result.rows as unknown as Claim[])[0] ?? null;
}

export async function completeBackupTransfer(db: DatabaseExecutor, claim: Claim, problem: BackupProblem | null, now: Date) {
  const minutes = [5, 15, 60][claim.attempt];
  const where = sql`copy_id=${claim.copyId} AND job_id=${claim.jobId}`;
  if (minutes && (problem === "unreachable" || problem === "repository_locked")) {
    const due = new Date(now.getTime() + minutes * 60_000);
    const changed = await db.execute(sql`UPDATE backup_transfers SET due_at=${due.toISOString()},
      attempt=attempt+1, job_id=NULL WHERE ${where} RETURNING copy_id`);
    return changed.rows.length ? "retry" : "stale";
  }
  const done = await db.execute(sql`DELETE FROM backup_transfers WHERE ${where} RETURNING copy_id`);
  return done.rows.length ? "settle" : "stale";
}

export async function stagedBackupReady(db: DatabaseExecutor, copyId: string) {
  return (await db.execute(sql`SELECT 1 FROM backup_transfers WHERE copy_id=${copyId} AND snapshot_id IS NOT NULL`)).rows.length > 0;
}
