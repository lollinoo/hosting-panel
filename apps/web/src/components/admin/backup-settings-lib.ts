import {
  BackupSettingsInputSchema,
  DEFAULT_BACKUP_HOUR_UTC,
  DEFAULT_BACKUP_RETENTION_DAYS,
  type AdminBackupTargetDto,
  type AdminSiteBackupStatusDto,
  type BackupLastRestoreDto,
  type BackupProblem,
  type BackupSettingsDto,
  type BackupSettingsInput,
} from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { siteChangeErrorMessage } from "@/lib/site-delete";

export const BACKUP_SITES_POLL_INTERVAL_MS = 5_000;

export type BackupFieldKey =
  | "endpoint"
  | "region"
  | "bucket"
  | "prefix"
  | "accessKeyId"
  | "secretAccessKey"
  | "scheduleHourUtc"
  | "retentionDays";

export type BackupFieldErrors = Partial<Record<BackupFieldKey, string>>;

export interface BackupFormDraft {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  scheduleHourUtc: number;
  retentionInput: string;
}

export interface BackupTargetDiff {
  endpoint: string;
  bucket: string;
  prefix: string;
}

export type PollLoadResult =
  | { kind: "ok"; sites: AdminSiteBackupStatusDto[] }
  | { kind: "stale" }
  | { kind: "error"; stop: boolean };

export interface ApiErrorDetail {
  field?: string;
  message?: string;
  reason?: string;
}

export const VALID_FIELD_KEYS: ReadonlySet<string> = new Set<BackupFieldKey>([
  "endpoint",
  "region",
  "bucket",
  "prefix",
  "accessKeyId",
  "secretAccessKey",
  "scheduleHourUtc",
  "retentionDays",
]);


/** Formats a UTC hour (0-23) as HH:00. */
export function formatUtcHour(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** Converts a UTC hour today into the reader's local HH:MM string. */
export function formatLocalHour(hour: number, locale: string): string {
  const date = new Date();
  date.setUTCHours(hour, 0, 0, 0);
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
}

/** Formats an ISO timestamp in the active locale. */
export function formatDateTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );
}

/** Formats the last nightly run date (YYYY-MM-DD) or returns the never-run label. */
export function formatNightlyDate(dateStr: string | null, locale: string, neverLabel: string): string {
  if (!dateStr) return neverLabel;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(`${dateStr}T00:00:00Z`),
    );
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(dateStr));
}

/**
 * Where backups can go, read from the destination list: "none" when no destination is live, "localOnly" when every live
 * one is on this server's disk, "offsite" otherwise. For the sites a destination is live when it is enabled, not
 * archived and named by a site policy (the default or one site's): a destination added on the Destinations tab joins no
 * policy, so nothing is backed up to it until a policy names it. Without the list (it could not be read) the S3
 * settings are all there is, as before: an S3 target means "offsite".
 */
export type BackupDestinationState = "none" | "localOnly" | "offsite";

const stateOfLive = (live: readonly AdminBackupTargetDto[]): BackupDestinationState => {
  if (live.length === 0) return "none";
  return live.every((x) => x.kind === "local") ? "localOnly" : "offsite";
};

const isUsable = (x: AdminBackupTargetDto) => !x.archivedAt && x.enabled;

/** A destination the sites' backups go to. */
const isLiveSiteDestination = (x: AdminBackupTargetDto) =>
  isUsable(x) && x.usage.policies.some((p) => p === "default_site" || p === "site");

/** A destination the panel copy goes to: the scheduler makes it to any usable destination the panel policy names. */
const isLivePanelDestination = (x: AdminBackupTargetDto) => isUsable(x) && x.usage.policies.includes("panel");

export function backupDestinationState(
  targets: readonly AdminBackupTargetDto[] | null | undefined,
  s3Configured: boolean,
): BackupDestinationState {
  if (!targets) return s3Configured ? "offsite" : "none";
  return stateOfLive(targets.filter(isLiveSiteDestination));
}

/**
 * Where the panel copy goes: the enabled, unarchived destinations that the panel policy names, whether or not a site
 * policy names them too. "localOnly" means the copy is on this server's disk and is lost with it. Without the list, the
 * S3 settings decide, as before.
 */
export function panelBackupDestinationState(
  targets: readonly AdminBackupTargetDto[] | null | undefined,
  s3Configured: boolean,
): BackupDestinationState {
  if (!targets) return s3Configured ? "offsite" : "none";
  return stateOfLive(targets.filter(isLivePanelDestination));
}

/** Checks whether endpoint, bucket, or prefix differs from the currently saved target. */
export function isBackupTargetChanged(
  saved: BackupSettingsDto,
  draft: BackupTargetDiff,
): boolean {
  if (!saved.configured) return false;
  return (
    draft.endpoint.trim() !== (saved.endpoint ?? "") ||
    draft.bucket.trim() !== (saved.bucket ?? "") ||
    draft.prefix.trim() !== saved.prefix
  );
}

/** Resolves a backup form field message key against the i18n catalog. */
export function backupFieldText(t: Messages["admin"]["backups"], key: string): string | null {
  const fields = t.field as Record<string, string>;
  return Object.hasOwn(fields, key) ? fields[key]! : null;
}

/** Maps a backup problem code to its catalog description, falling back to other. */
export function backupProblemText(
  t: Messages["admin"]["backups"],
  problem: BackupProblem | null | undefined,
): string {
  return t.problem[problem ?? "other"] ?? t.problem.other;
}

/** Validates the backup settings form with BackupSettingsInputSchema and required-secret rules. */
export function validateBackupSettingsForm(
  draft: BackupFormDraft,
  secretAlreadySet: boolean,
): { input: BackupSettingsInput; fieldErrors: BackupFieldErrors; hasUnknownError: boolean } {
  const retentionText = draft.retentionInput.trim();
  const input = {
    endpoint: draft.endpoint.trim(),
    region: draft.region.trim(),
    bucket: draft.bucket.trim(),
    prefix: draft.prefix.trim(),
    accessKeyId: draft.accessKeyId.trim(),
    ...(draft.secretAccessKey ? { secretAccessKey: draft.secretAccessKey } : {}),
    scheduleHourUtc: draft.scheduleHourUtc,
    retentionDays: retentionText === "" ? Number.NaN : Number(retentionText),
  };

  const fieldErrors: BackupFieldErrors = {};
  const parsed = BackupSettingsInputSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "");
      if (VALID_FIELD_KEYS.has(key)) {
        fieldErrors[key as BackupFieldKey] ??= issue.message;
      }
    }
  }
  if (!draft.secretAccessKey && !secretAlreadySet) {
    fieldErrors.secretAccessKey = "secret_access_key_required";
  }

  const hasUnknownError = !parsed.success && Object.keys(fieldErrors).length === 0;
  return {
    input: parsed.success ? parsed.data : (input as BackupSettingsInput),
    fieldErrors,
    hasUnknownError,
  };
}

/** Maps an upstream backup BFF error payload and HTTP status to actionable localized text. */
export function backupApiErrorText(
  m: Messages,
  status: number,
  json: unknown,
  scope: "settings" | "test" | "sites",
): string {
  const t = m.admin.backups;
  const errObj = (json as { error?: { code?: unknown; details?: unknown } } | null)?.error;
  const details = Array.isArray(errObj?.details) ? (errObj.details as ApiErrorDetail[]) : [];
  // A page kept open across a new sign-in only needs a reload: a code of its own, so no branch below takes it for another refusal.
  const code = refusalCode(typeof errObj?.code === "string" ? errObj.code : undefined, details[0]?.reason);

  // Fetch timeouts produce status 504 with INTERNAL_ERROR in upstream.ts; show the ambiguous test message.
  if (scope === "test" && (status === 504 || code === "OPERATION_AMBIGUOUS")) {
    return t.testAmbiguous;
  }
  if (status === 401 || code === "UNAUTHENTICATED") {
    return m.site.files.errors.UNAUTHENTICATED;
  }
  if (code === "NOT_SUPPORTED") {
    return t.state.notAvailable;
  }
  if (code === "VALIDATION_ERROR") {
    if (details.some((d) => d.message === "not_configured" || d.reason === "not_configured")) {
      return t.errors.notConfigured;
    }
    const fieldMsg = details.map((d) => d.message).find((k) => k && backupFieldText(t, k));
    if (fieldMsg) return backupFieldText(t, fieldMsg)!;
  }
  if (code === "RESOURCE_LOCKED") {
    if (details.some((d) => d.message === "not_ready" || d.reason === "not_ready")) {
      return t.errors.notReady;
    }
    // A restore of a site whose delete was asked says so, instead of "another change is running" (#322).
    const deleting = details.some((d) => d.message === "delete_requested" || d.reason === "delete_requested");
    return siteChangeErrorMessage(m, "RESOURCE_LOCKED", deleting ? "delete_requested" : undefined);
  }
  return errorMessage(m, code);
}

/** Text under a site's badge for its last restore, or null. */
export function adminRestoreText(
  t: Messages["admin"]["backups"],
  r: BackupLastRestoreDto | null,
  locale: string,
): string | null {
  if (!r) return null;
  const date = formatDateTime(r.backupStartedAt, locale);
  if (r.status === "running") return format(t.restore.running, { date });
  if (r.status === "succeeded") return r.problem ? backupProblemText(t, r.problem) : format(t.restore.done, { date });
  return `${format(t.restore.failed, { date })} ${backupProblemText(t, r.problem)}`;
}

/** Maps an administrator restore error to a text with a next step. */
export function adminRestoreErrorText(m: Messages, status: number, json: unknown): string {
  const details = (json as { error?: { details?: unknown } } | null)?.error?.details;
  const fields = Array.isArray(details) ? details.map((d) => (d as ApiErrorDetail | null)?.field) : [];
  if (fields.includes("confirmName")) return m.admin.backups.restore.wrongName;
  if (fields.includes("backupId")) return m.admin.backups.restore.noCopy;
  return backupApiErrorText(m, status, json, "sites");
}

/** True while a backup or a restore of the site runs. */
export function isSiteBusy(row: AdminSiteBackupStatusDto): boolean {
  return row.lastStatus === "running" || row.lastRestore?.status === "running";
}

/** Polls the admin sites backup list via non-overlapping setTimeout calls while any site is running. */
export function startBackupSitesPolling(opts: {
  load: () => Promise<PollLoadResult>;
  onSites: (sites: AdminSiteBackupStatusDto[]) => void;
  onError: () => void;
  intervalMs?: number;
}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const intervalMs = opts.intervalMs ?? BACKUP_SITES_POLL_INTERVAL_MS;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      if (stopped) return;
      const result = await opts
        .load()
        .catch((): PollLoadResult => ({ kind: "error", stop: false }));
      if (stopped) return;
      if (result.kind === "stale") {
        schedule();
        return;
      }
      if (result.kind === "error") {
        if (result.stop) {
          stopped = true;
          return;
        }
        opts.onError();
        schedule();
        return;
      }
      opts.onSites(result.sites);
      if (result.sites.some(isSiteBusy)) {
        schedule();
      } else {
        stopped = true;
      }
    }, intervalMs);
  };

  schedule();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}

export function draftFromSettings(settings: BackupSettingsDto): BackupFormDraft {
  return {
    endpoint: settings.endpoint ?? "",
    region: settings.region ?? "",
    bucket: settings.bucket ?? "",
    prefix: settings.prefix,
    accessKeyId: settings.accessKeyId ?? "",
    secretAccessKey: "",
    scheduleHourUtc: settings.scheduleHourUtc,
    retentionInput: String(settings.retentionDays),
  };
}

export function emptySettingsFrom(current: BackupSettingsDto): BackupSettingsDto {
  return {
    available: current.available,
    configured: false,
    endpoint: null,
    region: null,
    bucket: null,
    prefix: "",
    accessKeyId: null,
    secretAccessKeySet: false,
    scheduleHourUtc: DEFAULT_BACKUP_HOUR_UTC,
    retentionDays: DEFAULT_BACKUP_RETENTION_DAYS,
    lastNightlyRunOn: null,
    lastTest: null,
    updatedAt: null,
    // Clearing deletes the settings row (panel line) and the recorded copies (their total).
    lastPanelBackup: null,
    newestBackupsTotalBytes: 0,
  };
}
