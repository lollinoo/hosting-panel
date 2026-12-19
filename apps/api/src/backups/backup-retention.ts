import {
  MANUAL_BACKUPS_KEPT,
  PRE_UPDATE_BACKUPS_KEPT,
  type BackupKind,
  type BackupStatus,
} from "@hosting-panel/contracts";

export interface RetentionRow {
  id: string;
  kind: BackupKind;
  status: BackupStatus;
  snapshotId: string | null;
  startedAt: Date;
}

const MS_PER_DAY = 86_400_000;
/** High-frequency warm failover sync copies are retained in a separate compact window. */
export const WARM_SYNC_RETENTION_HOURS = 24;
export const WARM_SYNC_RETENTION_MS = WARM_SYNC_RETENTION_HOURS * 60 * 60 * 1000;
// Good copies kept per kind, each in its own slots; nightly copies only expire by age.
const KEPT_PER_KIND: Partial<Record<BackupKind, number>> = {
  manual: MANUAL_BACKUPS_KEPT,
  pre_update: PRE_UPDATE_BACKUPS_KEPT,
};

/** Selects expired or excess backups to forget in S3 or drop from the database. */
export function selectExpired(
  rows: readonly RetentionRow[],
  now: Date,
  retentionDays: number,
  siteExists: boolean,
): { forget: RetentionRow[]; drop: RetentionRow[] } {
  const cutoffMs = now.getTime() - retentionDays * MS_PER_DAY;
  const warmCutoffMs = now.getTime() - WARM_SYNC_RETENTION_MS;
  const byNewest = [...rows].sort(
    (a, b) =>
      b.startedAt.getTime() - a.startedAt.getTime() ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  // Exclude warm_sync so high-frequency failover syncs never displace nightly/manual/pre_update copies.
  // An existing site keeps its newest retentionDays standard good copies whatever the clock says (R207 restore.3).
  const recent = new Set(
    siteExists
      ? byNewest
          .filter((row) => row.kind !== "warm_sync" && row.status === "succeeded")
          .slice(0, retentionDays)
          .map((row) => row.id)
      : [],
  );
  const kept = new Set(
    Object.entries(KEPT_PER_KIND).flatMap(([kind, count]) =>
      byNewest
        .filter((row) => row.kind === kind && row.status === "succeeded")
        .slice(0, count)
        .map((row) => row.id),
    ),
  );
  // Always keep the newest good warm_sync on a live site so paused syncs never erase the last recovery point.
  const newestWarmSyncId = siteExists
    ? (byNewest.find((row) => row.kind === "warm_sync" && row.status === "succeeded")?.id ?? null)
    : null;

  const forget: RetentionRow[] = [];
  const drop: RetentionRow[] = [];

  for (const row of byNewest) {
    if (row.status === "running") {
      continue;
    }
    if (row.kind === "warm_sync") {
      // Deleted sites expire all non-running warm_sync rows (forget with snapshot, drop without) immediately.
      const warmExpired =
        !siteExists || (row.startedAt.getTime() < warmCutoffMs && row.id !== newestWarmSyncId);
      if (warmExpired) {
        (row.snapshotId ? forget : drop).push(row);
      }
      continue;
    }
    const expired = row.startedAt.getTime() < cutoffMs && !recent.has(row.id);
    const excess = row.kind in KEPT_PER_KIND && row.status === "succeeded" && !kept.has(row.id);
    if (!expired && !excess) {
      continue;
    }
    (row.snapshotId ? forget : drop).push(row);
  }

  return { forget, drop };
}
