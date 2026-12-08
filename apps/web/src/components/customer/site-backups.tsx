"use client";

import { Fragment, useEffect, useId, useRef, useState } from "react";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { hasRestorableCopy, labelledCopies, restorableCopies, statusView } from "@/lib/backup-copies";
import { formatDate, formatSize } from "@/lib/file-browser";
import type { KeptKeys } from "@/lib/keyed-send";

export * from "@/components/customer/site-backups-api";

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
  const onlyOneHintId = useId();

  const [data, setData] = useState<SiteBackupsDto>(initial);
  const [submitting, setSubmitting] = useState(false);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<"gone" | "failed" | null>(initialDownloadError);
  const [restoreTarget, setRestoreTarget] = useState<SiteBackupDto | null>(null);
  const [downloadSource, setDownloadSource] = useState<Record<string, string>>({});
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

  if (!data.available) {
    return (
      <Alert>
        <AlertDescription>{t.notAvailable}</AlertDescription>
      </Alert>
    );
  }

  if (!data.configured) {
    return (
      <Alert>
        <AlertDescription>{t.notSetUp}</AlertDescription>
      </Alert>
    );
  }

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
  const restoreSources = restoreTarget ? labelledCopies(t.target, restorableCopies(restoreTarget)) : [];
  const restoreOptions = restoreSources.length > 0 ? restoreSources : undefined;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <p className="text-sm text-muted-foreground">
            {format(t.subtitle, { days: data.retentionDays })}
          </p>
          <p className="text-xs text-muted-foreground">
            {format(t.backupNowHint, { kept: data.manualKept })}
          </p>
        </div>
        <Button type="button" onClick={handleBackupNow} disabled={submitting || busy}>
          {t.backupNow}
        </Button>
      </div>

      {policy && policy.choices.length > 0 ? (
        <BackupTargetChooser policy={policy} policyPath={policyPath} csrfToken={csrfToken} />
      ) : null}

      {isBackupRunning ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t.running}
        </p>
      ) : null}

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

      <Card>
        <CardContent className="p-0">
          {data.backups.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">{t.empty}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.columns.date}</TableHead>
                  <TableHead>{t.columns.kind}</TableHead>
                  <TableHead>{t.columns.size}</TableHead>
                  <TableHead>{t.columns.status}</TableHead>
                  <TableHead>{t.columns.expires}</TableHead>
                  <TableHead>{t.columns.actions}</TableHead>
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
                  const canUse = hasRestorableCopy(row);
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

                  const showPrepare = canUse && !busy && !rowReady && !rowPreparing;
                  const showRestore = canUse && !busy;

                  return (
                    <Fragment key={row.id}>
                      <TableRow className={problemText ? "border-b-0" : undefined}>
                        <TableCell>{formatDate(row.startedAt, locale)}</TableCell>
                        <TableCell>{t.kind[row.kind]}</TableCell>
                        <TableCell>{sizeText}</TableCell>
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
                                <p className="mt-1 text-xs text-muted-foreground">{t.copies.partialHelp}</p>
                              ) : null}
                            </>
                          ) : null}
                        </TableCell>
                        <TableCell>{expiryText}</TableCell>
                        <TableCell>
                          {!canUse ? (
                            "—"
                          ) : (
                            <div className="space-y-1.5">
                              {rowPreparing ? (
                                <p className="text-sm text-muted-foreground" role="status">
                                  {t.download.preparing}
                                </p>
                              ) : null}

                              {rowReady ? (
                                <div className="space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <a
                                      href={`${basePath}/${encodeURIComponent(row.id)}/download`}
                                      download
                                      className={buttonVariants({ variant: "outline", size: "sm" })}
                                    >
                                      {t.download.fetch}
                                    </a>
                                    {archive?.readyUntil ? (
                                      <span className="text-xs text-muted-foreground">
                                        {format(t.download.readyUntil, {
                                          time: formatDate(archive.readyUntil, locale),
                                        })}
                                      </span>
                                    ) : null}
                                  </div>
                                  <p className="text-xs text-muted-foreground">
                                    {t.download.warning}
                                  </p>
                                </div>
                              ) : null}

                              {rowArchiveProblem ? (
                                <p className="text-xs text-destructive">
                                  {`${t.download.failed} ${rowArchiveProblem}`}
                                </p>
                              ) : null}

                              {showPrepare || showRestore ? (
                                <div className="flex flex-wrap items-center gap-2">
                                  {showPrepare && sources.length > 1 ? (
                                    <select
                                      aria-label={t.restore.fromLabel}
                                      className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                                      disabled={submitting}
                                      value={downloadSource[row.id] ?? sources[0]?.targetId}
                                      onChange={(e) =>
                                        setDownloadSource((prev) => ({ ...prev, [row.id]: e.target.value }))
                                      }
                                    >
                                      {labelledCopies(t.target, sources).map((c) => (
                                        <option key={c.targetId} value={c.targetId}>
                                          {c.label}
                                        </option>
                                      ))}
                                    </select>
                                  ) : null}
                                  {showPrepare ? (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      disabled={submitting}
                                      aria-describedby={hasReadyArchive ? onlyOneHintId : undefined}
                                      onClick={() => void handlePrepareDownload(row)}
                                    >
                                      {t.download.prepare}
                                    </Button>
                                  ) : null}
                                  {showRestore ? (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      disabled={submitting}
                                      onClick={() => setRestoreTarget(row)}
                                    >
                                      {t.restore.button}
                                    </Button>
                                  ) : null}
                                </div>
                              ) : !rowPreparing && !rowReady && !rowArchiveProblem ? (
                                "—"
                              ) : null}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                      {problemText ? (
                        <TableRow>
                          <TableCell colSpan={6} className="border-t-0 pt-0 text-sm text-destructive">
                            {problemText}
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {hasReadyArchive ? (
        <p id={onlyOneHintId} className="text-xs text-muted-foreground">
          {t.download.onlyOne}
        </p>
      ) : null}

      <RestoreBackupDialog
        backup={restoreTarget}
        siteName={siteName}
        open={restoreTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRestoreTarget(null);
        }}
        onConfirm={handleConfirmRestore}
        copies={restoreOptions}
      />
    </div>
  );
}
