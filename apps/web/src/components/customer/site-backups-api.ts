import {
  ErrorCodeSchema,
  type BackupArchiveDto,
  type BackupLastRestoreDto,
  type SiteBackupDto,
  type SiteBackupsDto,
} from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { formatDate } from "@/lib/file-browser";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { siteChangeErrorMessage } from "@/lib/site-delete";

const DAY_MS = 86_400_000;
const QUOTA_FALLBACK_WINDOW_MS = 60 * 60_000;

export const BACKUP_POLL_INTERVAL_MS = 2_000;
export const BACKUP_POLL_LIMIT_MS = 10 * 60_000;

export type BackupExpiry = Date | "keptLatest" | null;
export type BackupActionKind = "backup" | "restore" | "download";

export interface BackupErrorResult {
  kind: "notSetUp" | "notAvailable" | "error";
  message: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Unwrap { data: SiteBackupsDto } returned by the customer backups route; reject bodies without valid data.
function parseSiteBackupsEnvelope(body: unknown): SiteBackupsDto | null {
  if (!isPlainRecord(body) || !isPlainRecord(body.data)) return null;
  const dto = body.data;
  if (
    typeof dto.available !== "boolean" ||
    typeof dto.configured !== "boolean" ||
    typeof dto.retentionDays !== "number" ||
    typeof dto.manualKept !== "number" ||
    (dto.runningOperationId !== null && typeof dto.runningOperationId !== "string") ||
    !Array.isArray(dto.backups)
  ) {
    return null;
  }
  return dto as unknown as SiteBackupsDto;
}

function defaultIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function formatExpiryDate(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
    dateStyle: "medium",
  }).format(date);
}

// Compute the last full day a backup is guaranteed kept, "keptLatest" if past retention, or null when uncompleted.
export function backupExpiry(
  row: Pick<SiteBackupDto, "status" | "startedAt">,
  retentionDays: number,
  now: Date = new Date(),
): BackupExpiry {
  // A partial backup keeps a restorable copy, so it expires like a completed one.
  if (row.status !== "succeeded" && (row.status as string) !== "partial") return null;
  const startedMs = Date.parse(row.startedAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(startedMs) || !Number.isFinite(nowMs) || !Number.isFinite(retentionDays) || retentionDays < 0) {
    return null;
  }
  const expiresAtMs = startedMs + retentionDays * DAY_MS;
  if (expiresAtMs < nowMs) return "keptLatest";
  return new Date(expiresAtMs - DAY_MS);
}

export function isBackupRunningDto(dto: SiteBackupsDto): boolean {
  return dto.runningOperationId !== null || dto.backups.some((row) => row.status === "running");
}

// True when a backup, restore, or archive preparation is currently active for the site.
export function siteBackupsBusy(dto: SiteBackupsDto): boolean {
  return (
    isBackupRunningDto(dto) ||
    dto.lastRestore?.status === "running" ||
    dto.backups.some((row) => row.archive?.status === "preparing")
  );
}

// True while the server lists the archive as ready. The server drops an expired archive from the list, so the
// browser's own clock (which can be set wrong) does not decide whether the download link is shown.
export function isArchiveReady(archive: BackupArchiveDto | null): boolean {
  return archive?.status === "ready";
}

// Optimistically mark a restore as running in local state once the POST returns 202.
export function applyRestoreStarted(
  prev: SiteBackupsDto,
  backup: Pick<SiteBackupDto, "id" | "startedAt">,
): SiteBackupsDto {
  return {
    ...prev,
    lastRestore: {
      backupId: backup.id,
      backupStartedAt: backup.startedAt,
      status: "running",
      finishedAt: null,
      problem: null,
    },
  };
}

// Optimistically mark the chosen row as preparing (and clear any prior single-site archive).
export function applyArchivePreparing(prev: SiteBackupsDto, backupId: string): SiteBackupsDto {
  return {
    ...prev,
    backups: prev.backups.map((row) => {
      if (row.id === backupId) {
        return {
          ...row,
          archive: { status: "preparing", readyUntil: null, problem: null },
        };
      }
      if (row.archive !== null) {
        return { ...row, archive: null };
      }
      return row;
    }),
  };
}

export interface RestoreBannerModel {
  variant: "default" | "warning" | "destructive";
  role: "status" | "alert";
  text: string;
}

// Build the restore status/outcome banner shown above the backups table (R78: undo_incomplete stands alone, and
// so do the two words whose sentence already says what happened and what to do, issue #199).
export function restoreBanner(
  m: Messages,
  lastRestore: BackupLastRestoreDto | null,
  locale: string,
): RestoreBannerModel | null {
  if (!lastRestore) return null;
  const t = m.site.backups;
  const date = formatDate(lastRestore.backupStartedAt, locale);

  if (lastRestore.status === "running") {
    return { variant: "default", role: "status", text: format(t.restore.running, { date }) };
  }

  if (lastRestore.status === "succeeded") {
    if (lastRestore.problem === null) {
      return { variant: "default", role: "status", text: format(t.restore.done, { date }) };
    }
    return {
      variant: "warning",
      role: "status",
      text: format(t.restore.doneAddressNotSet, { date }),
    };
  }

  if (
    lastRestore.problem === "undo_incomplete" ||
    lastRestore.problem === "outcome_unconfirmed" ||
    lastRestore.problem === "earlier_restore_unsettled"
  ) {
    return {
      variant: "destructive",
      role: "alert",
      text: t.copyProblem[lastRestore.problem],
    };
  }

  const problemKey =
    lastRestore.problem && Object.hasOwn(t.copyProblem, lastRestore.problem)
      ? lastRestore.problem
      : "other";
  return {
    variant: "destructive",
    role: "alert",
    text: `${t.restore.failed} ${t.copyProblem[problemKey]}`,
  };
}

export function resolveQuotaRetryIso(rawDetails: unknown[], retryAfter: string | null | undefined, now: Date): string {
  for (const detail of rawDetails) {
    if (
      isPlainRecord(detail) &&
      detail.field === "retryAt" &&
      typeof detail.message === "string" &&
      !Number.isNaN(Date.parse(detail.message))
    ) {
      return detail.message;
    }
  }
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    if (/^\d+$/.test(trimmed)) {
      return new Date(now.getTime() + Number(trimmed) * 1_000).toISOString();
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(now.getTime() + QUOTA_FALLBACK_WINDOW_MS).toISOString();
}

// Map an HTTP status and API error envelope to localized customer-safe copy.
export function backupErrorText(
  m: Messages,
  status: number,
  body: unknown,
  opts?: {
    action?: BackupActionKind;
    retryAfter?: string | null;
    locale?: string;
    now?: Date;
  },
): BackupErrorResult {
  const t = m.site.backups;
  const errObj = isPlainRecord(body) && isPlainRecord(body.error) ? body.error : null;
  const parsedCode = errObj ? ErrorCodeSchema.safeParse(errObj.code) : null;
  const code = parsedCode?.success ? parsedCode.data : null;
  const topMessage = errObj && typeof errObj.message === "string" ? errObj.message : "";
  const rawDetails = errObj && Array.isArray(errObj.details) ? errObj.details : [];
  // First of all: a page kept open across a new sign-in only needs a reload, whatever else the refusal says.
  const firstReason = isPlainRecord(rawDetails[0]) && typeof rawDetails[0].reason === "string" ? rawDetails[0].reason : undefined;
  if (refusalCode(typeof errObj?.code === "string" ? errObj.code : undefined, firstReason) === CSRF_STALE_CODE) {
    return { kind: "error", message: errorMessage(m, CSRF_STALE_CODE) };
  }

  const hasDetail = (key: string) =>
    topMessage === key ||
    rawDetails.some(
      (detail) =>
        isPlainRecord(detail) && (detail.reason === key || detail.message === key),
    );

  if ((status === 400 || code === "VALIDATION_ERROR") && hasDetail("not_configured")) {
    return { kind: "notSetUp", message: t.notSetUp };
  }
  if (
    (status === 400 || code === "VALIDATION_ERROR") &&
    rawDetails.some((detail) => isPlainRecord(detail) && detail.field === "confirmName")
  ) {
    return { kind: "error", message: t.restore.wrongName };
  }
  if (status === 422 || code === "NOT_SUPPORTED") {
    return { kind: "notAvailable", message: t.notAvailable };
  }
  if (status === 401 || code === "UNAUTHENTICATED") {
    return { kind: "error", message: m.site.files.errors.UNAUTHENTICATED };
  }
  if (code === "ORGANIZATION_SUSPENDED") {
    return { kind: "error", message: t.errors.ORGANIZATION_SUSPENDED };
  }
  if (code === "QUOTA_EXCEEDED") {
    const iso = resolveQuotaRetryIso(rawDetails, opts?.retryAfter, opts?.now ?? new Date());
    const formattedTime = formatDate(iso, opts?.locale ?? m.common.dateLocale);
    return { kind: "error", message: format(t.errors.tooMany, { time: formattedTime }) };
  }
  if (code === "RESOURCE_LOCKED") {
    if (hasDetail("not_ready")) {
      return { kind: "error", message: t.errors.notReady };
    }
    // A restore of a site whose delete was asked says so, instead of "another change is running" (#322).
    return { kind: "error", message: siteChangeErrorMessage(m, "RESOURCE_LOCKED", hasDetail("delete_requested") ? "delete_requested" : undefined) };
  }
  if (status === 502 || status === 504 || code === "OPERATION_AMBIGUOUS") {
    const action = opts?.action ?? "backup";
    return {
      kind: "error",
      message: action === "backup" ? t.errors.uncertain : t.errors.uncertainAction,
    };
  }
  if (code) {
    return { kind: "error", message: errorMessage(m, code) };
  }
  return { kind: "error", message: t.loadFailed };
}

// Return the localized customer message when polling reaches its time limit.
export function backupGiveUpText(m: Messages, dto?: SiteBackupsDto): string {
  if (dto && !isBackupRunningDto(dto)) {
    return m.site.backups.errors.stillWorking;
  }
  return m.site.backups.errors.stillRunning;
}

async function postBackupEndpoint(opts: {
  url: string;
  body: unknown;
  csrfToken: string;
  inFlightRef: { current: boolean };
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  /** The page's kept keys and this action's name in them: a 5xx or a lost reply keeps the key, so a retry replays. */
  keys?: KeptKeys;
  keyName: string;
}): Promise<Response | null> {
  if (opts.inFlightRef.current) return null;
  opts.inFlightRef.current = true;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const makeKey = opts.makeIdempotencyKey ?? defaultIdempotencyKey;
  const payload = JSON.stringify(opts.body);

  try {
    const res = await fetchImpl(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": opts.csrfToken,
        "Idempotency-Key": opts.keys ? keyFor(opts.keys, opts.keyName, payload) : makeKey(),
      },
      body: payload,
    });
    if (opts.keys) settleKey(opts.keys, opts.keyName, res.status);
    return res;
  } finally {
    opts.inFlightRef.current = false;
  }
}

// Send at most one manual backup POST request while an in-flight request is pending.
export async function triggerSiteBackup(opts: {
  basePath: string;
  csrfToken: string;
  inFlightRef: { current: boolean };
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  keys?: KeptKeys;
}): Promise<Response | null> {
  return postBackupEndpoint({
    url: opts.basePath,
    body: {},
    csrfToken: opts.csrfToken,
    inFlightRef: opts.inFlightRef,
    fetchImpl: opts.fetchImpl,
    makeIdempotencyKey: opts.makeIdempotencyKey,
    keys: opts.keys,
    keyName: "backup",
  });
}

// Send at most one restore POST request for a backup with typed confirmName.
export async function triggerRestoreBackup(opts: {
  basePath: string;
  backupId: string;
  confirmName: string;
  /** Only when the backup has more than one restorable copy. */
  targetId?: string;
  csrfToken: string;
  inFlightRef: { current: boolean };
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  keys?: KeptKeys;
}): Promise<Response | null> {
  return postBackupEndpoint({
    url: `${opts.basePath}/${encodeURIComponent(opts.backupId)}/restore`,
    body: { confirmName: opts.confirmName, ...(opts.targetId ? { targetId: opts.targetId } : {}) },
    csrfToken: opts.csrfToken,
    inFlightRef: opts.inFlightRef,
    fetchImpl: opts.fetchImpl,
    makeIdempotencyKey: opts.makeIdempotencyKey,
    keys: opts.keys,
    // One key per backup: another backup is another request, a changed copy replaces the key.
    keyName: `restore:${opts.backupId}`,
  });
}

// Send at most one download-preparation POST request for a backup row.
export async function triggerPrepareDownload(opts: {
  basePath: string;
  backupId: string;
  /** Only when the backup has more than one restorable copy. */
  targetId?: string;
  csrfToken: string;
  inFlightRef: { current: boolean };
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  keys?: KeptKeys;
}): Promise<Response | null> {
  return postBackupEndpoint({
    url: `${opts.basePath}/${encodeURIComponent(opts.backupId)}/download`,
    body: opts.targetId ? { targetId: opts.targetId } : {},
    csrfToken: opts.csrfToken,
    inFlightRef: opts.inFlightRef,
    fetchImpl: opts.fetchImpl,
    makeIdempotencyKey: opts.makeIdempotencyKey,
    keys: opts.keys,
    keyName: `download:${opts.backupId}`,
  });
}

export type SiteBackupTriggerOutcome =
  | { kind: "ignored" }
  | { kind: "started"; operationId: string }
  | { kind: "notAvailable" }
  | { kind: "notSetUp" }
  | { kind: "error"; message: string };

async function submitBackupAction(opts: {
  action: BackupActionKind;
  send: () => Promise<Response | null>;
  messages: Messages;
  locale?: string;
}): Promise<SiteBackupTriggerOutcome> {
  try {
    const res = await opts.send();
    if (!res) return { kind: "ignored" };

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    if (res.ok) {
      const operationId =
        isPlainRecord(body) && isPlainRecord(body.data) && typeof body.data.operationId === "string"
          ? body.data.operationId
          : null;
      if (operationId !== null) {
        return { kind: "started", operationId };
      }
      return { kind: "error", message: opts.messages.site.backups.loadFailed };
    }

    const mapped = backupErrorText(opts.messages, res.status, body, {
      action: opts.action,
      retryAfter: res.headers?.get?.("Retry-After") ?? null,
      locale: opts.locale,
    });
    if (mapped.kind === "notAvailable") return { kind: "notAvailable" };
    if (mapped.kind === "notSetUp") return { kind: "notSetUp" };
    return { kind: "error", message: mapped.message };
  } catch {
    return { kind: "error", message: opts.messages.site.backups.loadFailed };
  }
}

// Trigger a manual backup and unwrap { data: { operationId } }, treating missing data as a failed read.
export async function submitSiteBackup(opts: {
  basePath: string;
  csrfToken: string;
  inFlightRef: { current: boolean };
  messages: Messages;
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  keys?: KeptKeys;
  locale?: string;
}): Promise<SiteBackupTriggerOutcome> {
  return submitBackupAction({
    action: "backup",
    messages: opts.messages,
    locale: opts.locale,
    send: () => triggerSiteBackup(opts),
  });
}

// Trigger a backup restore and map 202 or error envelopes (confirmName, E11, ambiguous, etc.).
export async function submitRestoreBackup(opts: {
  basePath: string;
  backupId: string;
  confirmName: string;
  targetId?: string;
  csrfToken: string;
  inFlightRef: { current: boolean };
  messages: Messages;
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  keys?: KeptKeys;
  locale?: string;
}): Promise<SiteBackupTriggerOutcome> {
  return submitBackupAction({
    action: "restore",
    messages: opts.messages,
    locale: opts.locale,
    send: () => triggerRestoreBackup(opts),
  });
}

// Trigger preparation of a single-zip backup download archive and map 202 or error envelopes.
export async function submitPrepareDownload(opts: {
  basePath: string;
  backupId: string;
  targetId?: string;
  csrfToken: string;
  inFlightRef: { current: boolean };
  messages: Messages;
  fetchImpl?: typeof fetch;
  makeIdempotencyKey?: () => string;
  keys?: KeptKeys;
  locale?: string;
}): Promise<SiteBackupTriggerOutcome> {
  return submitBackupAction({
    action: "download",
    messages: opts.messages,
    locale: opts.locale,
    send: () => triggerPrepareDownload(opts),
  });
}

// Poll site backups on a bounded timer until backups, restore, and archive prep finish, fail auth, or hit the limit.
export function startBackupPolling(opts: {
  basePath: string;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  limitMs?: number;
  now?: () => number;
  onData: (dto: SiteBackupsDto) => void;
  onUnauthorized: (status: number) => void;
  onGiveUp: () => void;
}): () => void {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const intervalMs = opts.intervalMs ?? BACKUP_POLL_INTERVAL_MS;
  const limitMs = opts.limitMs ?? BACKUP_POLL_LIMIT_MS;
  const now = opts.now ?? Date.now;
  const startedAt = now();
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = () => {
    if (cancelled) return;
    if (now() - startedAt >= limitMs) {
      opts.onGiveUp();
      return;
    }
    timer = setTimeout(() => {
      void tick();
    }, intervalMs);
  };

  const tick = async () => {
    if (cancelled) return;
    if (now() - startedAt >= limitMs) {
      opts.onGiveUp();
      return;
    }

    try {
      const res = await fetchImpl(opts.basePath, {
        method: "GET",
        headers: { accept: "application/json" },
      });
      if (cancelled) return;

      if (res.status === 401 || res.status === 403 || res.status === 404) {
        opts.onUnauthorized(res.status);
        return;
      }

      if (res.ok) {
        const dto = parseSiteBackupsEnvelope(await res.json());
        if (cancelled) return;
        if (dto) {
          opts.onData(dto);
          if (!siteBackupsBusy(dto)) return;
        }
      }
    } catch {
      // Transient fetch failure: keep polling within the bounded window.
    }

    scheduleNext();
  };

  scheduleNext();
  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/** Saves the site's destination choice; null returns to the provider's default. Resolves to true on 2xx. */
export async function saveSiteBackupPolicy(opts: {
  policyPath: string;
  targetIds: string[] | null;
  csrfToken: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(opts.policyPath, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-csrf-token": opts.csrfToken },
      body: JSON.stringify({ targetIds: opts.targetIds }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

