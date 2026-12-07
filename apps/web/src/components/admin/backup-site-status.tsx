"use client";

import { AlertTriangle } from "lucide-react";
import type { AdminSiteBackupStatusDto, BackupStatus } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatSize } from "@/lib/file-browser";
import {
  adminRestoreText,
  backupProblemText,
  formatDateTime,
  isSiteBusy,
  type BackupDestinationState,
} from "@/components/admin/backup-settings-lib";

const EMPTY_CELL = "—";

const SITE_TONE: Record<BackupStatus | "never", Tone> = {
  succeeded: "ok",
  failed: "down",
  running: "busy",
  partial: "warn",
  never: "idle",
};

/** The per-site backup status: when each site was last saved, how big it is, and "Back up now" and "Restore". The requests are the page's. */
export function BackupSiteStatus({
  sites,
  sitesError,
  totalBytes,
  destinations,
  busy,
  startingSiteId,
  onRun,
  onRestore,
}: {
  sites: AdminSiteBackupStatusDto[] | null;
  sitesError: string | null;
  /** The size of the newest backups of all sites together. */
  totalBytes: number;
  destinations: BackupDestinationState;
  /** True while any request of the page runs. */
  busy: boolean;
  startingSiteId: string | null;
  onRun: (siteId: string) => void;
  onRestore: (row: AdminSiteBackupStatusDto) => void;
}) {
  const t = useMessages().admin.backups;
  const locale = useLocale();
  const RunIcon = ACTION_ICON.backup;
  const RetryIcon = ACTION_ICON.retry;
  const RestoreIcon = ACTION_ICON.restore;
  const totalLine = sites?.length ? format(t.sitesTotal, { size: formatSize(totalBytes, locale) }) : undefined;

  return (
    <Panel title={t.sitesTitle} description={totalLine}>
      {sitesError && (
        <div className="px-5 pt-4">
          <Alert variant="destructive" role="alert">
            <AlertDescription>{sitesError}</AlertDescription>
          </Alert>
        </div>
      )}
      {sites === null ? (
        !sitesError && (
          <div className="px-5 py-4">
            <Alert variant="destructive" role="alert">
              <AlertDescription>{t.sitesLoadFailed}</AlertDescription>
            </Alert>
          </div>
        )
      ) : sites.length === 0 ? (
        <div className="p-5">
          <EmptyState title={t.sitesEmpty} />
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.columns.site}</TableHead>
              <TableHead className="hidden md:table-cell">{t.columns.owner}</TableHead>
              <TableHead className="hidden text-right lg:table-cell">{t.columns.lastSuccess}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{t.columns.size}</TableHead>
              <TableHead className="hidden text-right xl:table-cell">{t.columns.lastAttempt}</TableHead>
              <TableHead>{t.columns.state}</TableHead>
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t.columns.action}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sites.map((row) => {
              const stateKey = row.lastStatus ?? "never";
              const rowBusy = isSiteBusy(row);
              const restoreText = adminRestoreText(t, row.lastRestore, locale);
              const Run = row.lastStatus === "failed" ? RetryIcon : RunIcon;
              return (
                <TableRow key={row.siteId}>
                  <TableCell className="font-medium">{row.siteName}</TableCell>
                  <TableCell className="hidden md:table-cell">{row.organizationName}</TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right tabular-nums lg:table-cell" suppressHydrationWarning>
                    {row.lastSuccessAt ? formatDateTime(row.lastSuccessAt, locale) : EMPTY_CELL}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right tabular-nums sm:table-cell">
                    {row.lastSuccessSizeBytes === null ? EMPTY_CELL : formatSize(row.lastSuccessSizeBytes, locale)}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right tabular-nums xl:table-cell" suppressHydrationWarning>
                    {row.lastAttemptAt ? formatDateTime(row.lastAttemptAt, locale) : EMPTY_CELL}
                  </TableCell>
                  <TableCell>
                    <StatusPill tone={SITE_TONE[stateKey]}>
                      {stateKey === "partial" && <AlertTriangle className="size-3" aria-hidden="true" />}
                      {t.siteState[stateKey]}
                    </StatusPill>
                    {(row.lastStatus === "failed" || (row.lastStatus === "partial" && row.problem)) && (
                      <p className="mt-1 text-caption text-down">{backupProblemText(t, row.problem)}</p>
                    )}
                    {restoreText && (
                      <p role="status" className={`mt-1 text-caption ${row.lastRestore?.problem ? "text-down" : "text-muted"}`}>
                        {restoreText}
                      </p>
                    )}
                  </TableCell>
                  <TableCell className="w-12 text-right">
                    <RowActions label={format(t.actionsFor, { name: row.siteName })}>
                      <RowActionsItem
                        icon={Run}
                        disabled={destinations === "none" || rowBusy || busy || startingSiteId !== null}
                        onSelect={() => onRun(row.siteId)}
                      >
                        {row.lastStatus === "failed" ? t.retry : t.runNow}
                      </RowActionsItem>
                      {row.lastSuccessAt !== null && (
                        <>
                          <RowActionsSeparator />
                          <RowActionsItem icon={RestoreIcon} tone="destructive" disabled={rowBusy || busy} onSelect={() => onRestore(row)}>
                            {t.restore.button}
                          </RowActionsItem>
                        </>
                      )}
                    </RowActions>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </Panel>
  );
}
