import { listAppStackBackupsForRetention, releaseAppStackArchive, type AppStackBackupRow, type DatabaseExecutor } from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";

/**
 * Releases the archive the executor holds for a backup that is about to go (#61). Best effort: the executor drops an
 * archive nobody reads by itself, so a refusal or a lost answer must not hold up the retention or the delete that asks.
 * True when the executor answered, false when there was nothing to ask or it did not.
 */
export async function discardAppStackArchive(
  executor: DockerExecutorPort,
  backup: Pick<AppStackBackupRow, "archiveOperationId" | "archiveStatus">,
): Promise<boolean> {
  if (backup.archiveOperationId === null || backup.archiveStatus === null) return false;
  try {
    await executor.backups({ action: "discardArchive", jobId: backup.archiveOperationId });
    return true;
  } catch {
    // The executor expires an archive nobody collects.
    return false;
  }
}

/**
 * Releases whatever archive an application has, for the delete of the application. The row stops naming an archive the
 * executor has answered for, so the observer's start-up release (#357) asks only for what a delete left behind.
 */
export async function discardAppStackArchives(db: DatabaseExecutor, executor: DockerExecutorPort, stackId: string): Promise<void> {
  try {
    for (const backup of await listAppStackBackupsForRetention(db, stackId)) {
      if (await discardAppStackArchive(executor, backup)) await releaseAppStackArchive(db, backup.id, backup.archiveOperationId!);
    }
  } catch {
    // The application is deleted already; the archive expires by itself.
  }
}
