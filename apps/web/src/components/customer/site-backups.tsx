"use client";

import { useEffect, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import type { SiteBackupDto, SiteBackupPolicyDto, SiteBackupsDto } from "@hosting-panel/contracts";
import { RestoreBackupDialog } from "@/components/customer/restore-backup-dialog";
import {
  applyArchivePreparing,
  applyRestoreStarted,
  backupErrorText,
  backupExpiry,
  backupGiveUpText,
  formatExpiryDate,
  isArchiveReady,
  isBackupRunningDto,
  restoreBanner,
  siteBackupsBusy,
  startBackupPolling,
  submitPrepareDownload,
  submitRestoreBackup,
  submitSiteBackup,
  type SiteBackupTriggerOutcome,
} from "@/components/customer/site-backups-api";
import { BackupTargetChooser, CopiesList, StatusIcon } from "@/components/customer/site-backups-parts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { CatalogSection } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { NativeSelect } from "@/components/ui/native-select";
import { FeatureOff } from "@/components/shared/page-notice";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { hasRestorableCopy, labelledCopies, restorableCopies, statusView } from "@/lib/backup-copies";
import { formatDate, formatSize } from "@/lib/file-browser";
import type { KeptKeys } from "@/lib/keyed-send";

export {
  BACKUP_POLL_INTERVAL_MS,
  BACKUP_POLL_LIMIT_MS,
  applyArchivePreparing,
  applyRestoreStarted,
  backupErrorText,
  backupExpiry,
  backupGiveUpText,
  formatExpiryDate,
  isArchiveReady,
  isBackupRunningDto,
  resolveQuotaRetryIso,
  restoreBanner,
  saveSiteBackupPolicy,
  siteBackupsBusy,
  startBackupPolling,
  submitPrepareDownload,
  submitRestoreBackup,
  submitSiteBackup,
  triggerPrepareDownload,
  triggerRestoreBackup,
  triggerSiteBackup,
} from "@/components/customer/site-backups-api";
export type {
  BackupActionKind,
  BackupErrorResult,
  BackupExpiry,
  RestoreBannerModel,
  SiteBackupTriggerOutcome,
} from "@/components/customer/site-backups-api";

/** The address of a ready archive, one request on the backup's id. */
export function backupDownloadHref(basePath: string, backupId: string): string {
  return `${basePath}/${encodeURIComponent(backupId)}/download`;
}

// The archive is a file: a click on a link built here starts one request, where a router link would fetch the page first.
function downloadArchive(href: string) {
  const link = document.createElement("a");
  link.href = href;
  link.download = "";
  document.body.append(link);
  link.click();
  link.remove();
}

export interface SiteBackupsProps {
  basePath: string;
  initial: SiteBackupsDto;
  csrfToken: string;
  siteName?: string;
  initialDownloadError?: "gone" | "failed" | null;
  /** The destination choice; null or without choices hides the chooser. */
  policy?: SiteBackupPolicyDto | null;
}

// Render the customer backups tab state machine, restore/download actions, and failure notes.
export function SiteBackups({
  basePath,
  initial,
  csrfToken,
  siteName = "",
  initialDownloadError = null,
  policy = null,
}: SiteBackupsProps) {
  const m = useMessages();
  const locale = useLocale();
  const t = m.site.backups;

  const [data, setData] = useState<SiteBackupsDto>(initial);
  const [submitting, setSubmitting] = useState(false);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<"gone" | "failed" | null>(initialDownloadError);
  const [restoreTarget, setRestoreTarget] = useState<SiteBackupDto | null>(null);
  const [downloadSource, setDownloadSource] = useState<Record<string, string>>({});
  const [destDrawerOpen, setDestDrawerOpen] = useState(false);
  const inFlightRef = useRef(false);
  const latestDataRef = useRef<SiteBackupsDto>(initial);
  const keys = useRef<KeptKeys>({});

  useEffect(() => {
    latestDataRef.current = data;
  }, [data]);

  const busy = siteBackupsBusy(data);
  const isBackupRunning = isBackupRunningDto(data);

  useEffect(() => {
    if (!busy || pollTimedOut) return;
    return startBackupPolling({
      basePath,
      onData: (dto) => {
        setData(dto);
      },
      onUnauthorized: (status) => {
        setPollTimedOut(true);
        setErrorText(backupErrorText(m, status, null, { locale: m.common.dateLocale }).message);
      },
      onGiveUp: () => {
        setPollTimedOut(true);
        setErrorText(backupGiveUpText(m, latestDataRef.current));
      },
    });
  }, [busy, pollTimedOut, basePath, m]);

  if (!data.available) return <FeatureOff>{t.notAvailable}</FeatureOff>;
  if (!data.configured) return <FeatureOff>{t.notSetUp}</FeatureOff>;

  function applyNonStartOutcome(outcome: SiteBackupTriggerOutcome, setPageError: boolean): string | null {
    if (outcome.kind === "ignored" || outcome.kind === "started") return null;
    if (outcome.kind === "notAvailable") {
      setData((prev) => ({ ...prev, available: false, configured: false, runningOperationId: null }));
      return null;
    }
    if (outcome.kind === "notSetUp") {
      setData((prev) => ({ ...prev, configured: false, runningOperationId: null }));
      return null;
    }
    if (setPageError) {
      setErrorText(outcome.message);
    }
    return outcome.message;
  }

  async function handleBackupNow() {
    if (inFlightRef.current || submitting || busy) return;
    setSubmitting(true);
    setErrorText(null);
    setDownloadError(null);
    setPollTimedOut(false);

    try {
      const outcome = await submitSiteBackup({
        basePath,
        csrfToken,
        inFlightRef,
        keys: keys.current,
        messages: m,
        locale,
      });
      if (outcome.kind === "started") {
        setData((prev) => ({ ...prev, runningOperationId: outcome.operationId }));
        return;
      }
      applyNonStartOutcome(outcome, true);
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePrepareDownload(row: SiteBackupDto) {
    if (inFlightRef.current || submitting || busy) return;
    setSubmitting(true);
    setErrorText(null);
    setDownloadError(null);
    setPollTimedOut(false);

    const sources = restorableCopies(row);
    const chosen = downloadSource[row.id];
    const targetId =
      sources.length > 1 ? (sources.find((c) => c.targetId === chosen) ?? sources[0])?.targetId : undefined;

    try {
      const outcome = await submitPrepareDownload({
        basePath,
        backupId: row.id,
        targetId,
        csrfToken,
        inFlightRef,
        keys: keys.current,
        messages: m,
        locale,
      });
      if (outcome.kind === "started") {
        setData((prev) => applyArchivePreparing(prev, row.id));
        return;
      }
      applyNonStartOutcome(outcome, true);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmRestore(confirmName: string, targetId?: string): Promise<string | null> {
    if (!restoreTarget) return null;
    const target = restoreTarget;
    setErrorText(null);
    setDownloadError(null);
    setPollTimedOut(false);

    const outcome = await submitRestoreBackup({
      basePath,
      backupId: target.id,
      confirmName,
      targetId,
      csrfToken,
      inFlightRef,
      keys: keys.current,
      messages: m,
      locale,
    });
    if (outcome.kind === "ignored") return null;
    if (outcome.kind === "started") {
      setRestoreTarget(null);
      setData((prev) => applyRestoreStarted(prev, target));
      return null;
    }
    if (outcome.kind === "notAvailable" || outcome.kind === "notSetUp") {
      setRestoreTarget(null);
      applyNonStartOutcome(outcome, false);
      return null;
    }
    return outcome.message;
  }

  const now = new Date();
  const hasReadyArchive = data.backups.some((row) => isArchiveReady(row.archive));
  const currentRestoreBanner = restoreBanner(m, data.lastRestore, locale);
  const policyPath = basePath.replace(/\/backups$/, "/backup-policy");
  const savedHasLocal = Boolean(
    policy &&
      !policy.inherited &&
      policy.targetIds.some((id) => policy.choices.find((c) => c.id === id)?.kind === "local"),
  );
  const restoreSources = restoreTarget ? labelledCopies(t.target, restorableCopies(restoreTarget)) : [];
  const restoreOptions = restoreSources.length > 0 ? restoreSources : undefined;

  const hasMenu = (row: SiteBackupDto) => {
    if (!hasRestorableCopy(row)) return false;
    return !busy || isArchiveReady(row.archive);
  };
  const showActions = data.backups.some(hasMenu);

  return (
    <div className="space-y-6">
      {currentRestoreBanner ? (
        <Alert variant={currentRestoreBanner.variant} role={currentRestoreBanner.role}>
          <AlertDescription>{currentRestoreBanner.text}</AlertDescription>
        </Alert>
      ) : null}

      {downloadError ? (
        <Alert variant={downloadError === "gone" ? "warning" : "destructive"} role="alert">
          <AlertDescription>
            {downloadError === "gone" ? t.download.gone : t.download.fetchFailed}
          </AlertDescription>
        </Alert>
      ) : null}

      {errorText ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{errorText}</AlertDescription>
        </Alert>
      ) : null}

      {savedHasLocal ? (
        <Alert role="note">
          <AlertDescription>{t.target.localWarning}</AlertDescription>
        </Alert>
      ) : null}

      <CatalogSection
        title={t.title}
        description={format(t.subtitle, { days: data.retentionDays })}
        actions={
          <>
            {policy && policy.choices.length > 0 ? (
              <Button type="button" variant="outline" onClick={() => setDestDrawerOpen(true)}>
                <Settings2 className="size-3.5" aria-hidden />
                {t.catalog.changeDestination}
              </Button>
            ) : null}
            <Button type="button" onClick={handleBackupNow} disabled={submitting || busy}>
              <ACTION_ICON.backup aria-hidden />
              {t.backupNow}
            </Button>
          </>
        }
      >
        <div className="space-y-1 border-b px-5 py-3 text-caption text-muted">
          {hasReadyArchive ? <p id="site-backup-only-one">{t.download.onlyOne}</p> : null}
          <p>{format(t.backupNowHint, { kept: data.manualKept })}</p>
          {isBackupRunning ? (
            <p role="status">{t.running}</p>
          ) : null}
        </div>
        {data.backups.length === 0 ? (
          <div className="p-5">
            <EmptyState title={t.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-right">{t.columns.date}</TableHead>
                <TableHead className="hidden sm:table-cell">{t.columns.kind}</TableHead>
                <TableHead className="hidden text-right sm:table-cell">{t.columns.size}</TableHead>
                <TableHead>{t.columns.status}</TableHead>
                <TableHead className="hidden text-right md:table-cell">{t.columns.expires}</TableHead>
                {showActions ? (
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{t.columns.actions}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.backups.map((row) => {
                const expiry = backupExpiry(row, data.retentionDays, now);
                const expiryText =
                  expiry === null
                    ? "—"
                    : expiry === "keptLatest"
                      ? t.keptLatest
                      : formatExpiryDate(expiry, locale);
                const sizeText = row.sizeBytes === null ? "—" : formatSize(row.sizeBytes, locale);
                const view = statusView(row.status);
                const copies = row.copies ?? [];
                const sources = restorableCopies(row);
                // One succeeded off-server copy is the pre-existing single destination: nothing new to say.
                const only = copies.length === 1 ? copies[0] : undefined;
                const showCopies = copies.length > 1 || (only !== undefined && (only.kind !== "s3" || only.status !== "succeeded"));
                const problemText =
                  row.status === "failed" && row.problem
                    ? Object.hasOwn(t.problem, row.problem)
                      ? t.problem[row.problem]
                      : t.problem.other
                    : null;

                const archive = row.archive;
                const rowReady = isArchiveReady(archive);
                const rowPreparing = archive?.status === "preparing";
                const rowArchiveProblem =
                  archive?.status === "failed"
                    ? archive.problem && Object.hasOwn(t.copyProblem, archive.problem)
                      ? t.copyProblem[archive.problem]
                      : t.copyProblem.other
                    : null;

                const canUse = hasRestorableCopy(row);
                const showPrepare = canUse && !busy && !rowReady && !rowPreparing;
                const showRestore = canUse && !busy;
                const downloadHref = backupDownloadHref(basePath, row.id);

                return (
                  <TableRow key={row.id}>
                    <TableCell className="text-right tabular-nums" suppressHydrationWarning>
                      {formatDate(row.startedAt, locale)}
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">{t.kind[row.kind]}</TableCell>
                    <TableCell className="hidden text-right tabular-nums sm:table-cell">{sizeText}</TableCell>
                    <TableCell>
                      <Badge
                        variant={view.variant}
                        title={view.textKey === "partial" ? t.status.partialLong : undefined}
                      >
                        <StatusIcon icon={view.icon} />
                        {t.status[view.textKey as keyof typeof t.status]}
                      </Badge>
                      {showCopies ? (
                        <>
                          <CopiesList copies={copies} t={t} locale={locale} />
                          {view.textKey === "partial" ? (
                            <p className="mt-1 text-caption text-muted">{t.copies.partialHelp}</p>
                          ) : null}
                        </>
                      ) : null}
                      {problemText ? <p className="mt-1 text-caption text-down">{problemText}</p> : null}
                      {canUse && rowPreparing ? (
                        <p className="mt-1 text-caption text-muted" role="status">
                          {t.download.preparing}
                        </p>
                      ) : null}
                      {canUse && rowReady ? (
                        <div className="mt-1 space-y-0.5 text-caption text-muted">
                          {archive?.readyUntil ? (
                            <p suppressHydrationWarning>
                              {format(t.download.readyUntil, { time: formatDate(archive.readyUntil, locale) })}
                            </p>
                          ) : null}
                          <p>{t.download.warning}</p>
                        </div>
                      ) : null}
                      {canUse && rowArchiveProblem ? (
                        <p className="mt-1 text-caption text-down">{`${t.download.failed} ${rowArchiveProblem}`}</p>
                      ) : null}
                      {showPrepare && sources.length > 1 ? (
                        <NativeSelect
                          aria-label={t.restore.fromLabel}
                          wrapperClassName="mt-2 max-w-56"
                          disabled={submitting}
                          value={downloadSource[row.id] ?? sources[0]?.targetId}
                          onChange={(e) => setDownloadSource((prev) => ({ ...prev, [row.id]: e.target.value }))}
                        >
                          {labelledCopies(t.target, sources).map((c) => (
                            <option key={c.targetId} value={c.targetId}>
                              {c.label}
                            </option>
                          ))}
                        </NativeSelect>
                      ) : null}
                      <span className="mt-1 block text-caption text-muted md:hidden" suppressHydrationWarning>
                        {t.columns.expires}: {expiryText}
                      </span>
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums md:table-cell" suppressHydrationWarning>
                      {expiryText}
                    </TableCell>
                    {showActions ? (
                      <TableCell className="w-12 text-right">
                        {hasMenu(row) ? (
                          <RowActions label={format(t.actionsFor, { date: formatDate(row.startedAt, locale) })}>
                            {rowReady ? (
                              <RowActionsItem
                                icon={ACTION_ICON.download}
                                onSelect={() => downloadArchive(downloadHref)}
                              >
                                {t.download.fetch}
                              </RowActionsItem>
                            ) : null}
                            {showPrepare ? (
                              <RowActionsItem
                                icon={ACTION_ICON.download}
                                disabled={submitting}
                                aria-describedby={hasReadyArchive ? "site-backup-only-one" : undefined}
                                onSelect={() => void handlePrepareDownload(row)}
                              >
                                {t.download.prepare}
                              </RowActionsItem>
                            ) : null}
                            {showRestore ? (
                              <RowActionsItem
                                icon={ACTION_ICON.restore}
                                disabled={submitting}
                                onSelect={() => setRestoreTarget(row)}
                              >
                                {t.restore.button}
                              </RowActionsItem>
                            ) : null}
                          </RowActions>
                        ) : null}
                      </TableCell>
                    ) : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CatalogSection>

      {policy && policy.choices.length > 0 ? (
        <Drawer
          open={destDrawerOpen}
          onOpenChange={setDestDrawerOpen}
          title={t.catalog.destinationDrawerTitle}
          description={t.catalog.destinationDrawerDesc}
        >
          <BackupTargetChooser policy={policy} policyPath={policyPath} csrfToken={csrfToken} />
        </Drawer>
      ) : null}

      <RestoreBackupDialog
        backup={restoreTarget}
        siteName={siteName}
        open={restoreTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRestoreTarget(null);
        }}
        onConfirm={handleConfirmRestore}
        onCloseAutoFocus={returnFocusToRowActions}
        copies={restoreOptions}
      />
    </div>
  );
}
