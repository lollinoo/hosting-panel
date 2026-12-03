import { listAppStackBackupsForRetention, type AppStackBackupRow, type DatabaseExecutor } from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";

/**
 * Releases the archive the executor holds for a backup that is about to go (#61). Best effort: the executor drops an
 * archive nobody reads by itself, so a refusal or a lost answer must not hold up the retention or the delete that asks.
 */
export async function discardAppStackArchive(
  executor: DockerExecutorPort,
  backup: Pick<AppStackBackupRow, "archiveOperationId" | "archiveStatus">,
): Promise<void> {
  if (backup.archiveOperationId === null || backup.archiveStatus === null) return;
  try {
    await executor.backups({ action: "discardArchive", jobId: backup.archiveOperationId });
  } catch {
    // The executor expires an archive nobody collects.
  }
}

/** Releases whatever archive an application has, for the delete of the application. */
export async function discardAppStackArchives(db: DatabaseExecutor, executor: DockerExecutorPort, stackId: string): Promise<void> {
  try {
    for (const backup of await listAppStackBackupsForRetention(db, stackId)) await discardAppStackArchive(executor, backup);
  } catch {
    // The application is deleted already; the archive expires by itself.
  }
}
