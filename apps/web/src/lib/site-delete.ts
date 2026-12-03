import { errorMessage, type Messages } from "@/i18n";

/**
 * What a refused delete says. The API gives a delete that something still holds (a restore that is finishing, a backup
 * that is running) a 409 with one of two reasons; those get their own words, and so does a delete the panel could not
 * check (503). Any other refusal, a 409 without a reason included, keeps the text of its code.
 */
export function deleteErrorMessage(m: Messages, code: string, reason?: string): string {
  if (code === "RESOURCE_LOCKED") {
    if (reason === "restore_settling") return m.site.delete.restoreSettling;
    if (reason === "backup_running") return m.site.delete.backupRunning;
  }
  // The panel could not ask whether a backup task holds the site, so nothing was deleted.
  if (code === "DOCKER_ENGINE_UNAVAILABLE") return m.site.delete.unavailable;
  return errorMessage(m, code);
}

/**
 * What a refused change of a site says. A site whose delete was asked is not changed, even when the delete failed halfway
 * (409 `delete_requested`, #322): that gets its own words instead of "another change is running". Any other refusal keeps
 * the text of its code.
 */
export function siteChangeErrorMessage(m: Messages, code: string, reason?: string): string {
  if (code === "RESOURCE_LOCKED" && reason === "delete_requested") return m.site.manage.deleteRequested;
  return errorMessage(m, code);
}
