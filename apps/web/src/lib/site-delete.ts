import { errorMessage, type Messages } from "@/i18n";

/**
 * What a refused delete says. The API gives a delete that something still holds (a restore that is finishing, a backup
 * that is running) a 409 with one of two reasons; those get their own words. Any other refusal, a 409 without a reason
 * included, keeps the text of its code.
 */
export function deleteErrorMessage(m: Messages, code: string, reason?: string): string {
  if (code === "RESOURCE_LOCKED") {
    if (reason === "restore_settling") return m.site.delete.restoreSettling;
    if (reason === "backup_running") return m.site.delete.backupRunning;
  }
  return errorMessage(m, code);
}
