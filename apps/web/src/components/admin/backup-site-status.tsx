"use client";

import type { AdminSiteBackupStatusDto, BackupStatus } from "@hosting-panel/contracts";
import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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

const SITE_BADGE_VARIANT: Record<BackupStatus | "never", BadgeVariant> = {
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

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t.sitesTitle}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {sitesError && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{sitesError}</AlertDescription>
          </Alert>
        )}
        {sites === null ? (
          !sitesError && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{t.sitesLoadFailed}</AlertDescription>
            </Alert>
          )
        ) : sites.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.sitesEmpty}</p>
        ) : (
          <>
          <p className="text-sm text-muted-foreground">
            {format(t.sitesTotal, { size: formatSize(totalBytes, locale) })}
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.columns.site}</TableHead>
                <TableHead>{t.columns.owner}</TableHead>
                <TableHead>{t.columns.lastSuccess}</TableHead>
                <TableHead>{t.columns.size}</TableHead>
                <TableHead>{t.columns.lastAttempt}</TableHead>
                <TableHead>{t.columns.state}</TableHead>
                <TableHead>{t.columns.action}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sites.map((row) => {
                const stateKey = row.lastStatus ?? "never";
                const rowBusy = isSiteBusy(row);
                const restoreText = adminRestoreText(t, row.lastRestore, locale);
                return (
                  <TableRow key={row.siteId}>
                    <TableCell className="font-medium">{row.siteName}</TableCell>
                    <TableCell>{row.organizationName}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {row.lastSuccessAt
                        ? formatDateTime(row.lastSuccessAt, locale)
                        : EMPTY_CELL}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {row.lastSuccessSizeBytes === null
                        ? EMPTY_CELL
                        : formatSize(row.lastSuccessSizeBytes, locale)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {row.lastAttemptAt
                        ? formatDateTime(row.lastAttemptAt, locale)
                        : EMPTY_CELL}
                    </TableCell>
                    <TableCell>
                      <Badge variant={SITE_BADGE_VARIANT[stateKey]} className="gap-1">
                        {stateKey === "partial" && <AlertTriangle className="size-3" aria-hidden="true" />}
                        {t.siteState[stateKey]}
                      </Badge>
                      {(row.lastStatus === "failed" || (row.lastStatus === "partial" && row.problem)) && (
                        <p className="mt-1 text-xs text-destructive">
                          {backupProblemText(t, row.problem)}
                        </p>
                      )}
                      {restoreText && (
                        <p
                          role="status"
                          className={`mt-1 text-xs ${row.lastRestore?.problem ? "text-destructive" : "text-muted-foreground"}`}
                        >
                          {restoreText}
                        </p>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={
                            destinations === "none" ||
                            rowBusy ||
                            busy ||
                            startingSiteId !== null
                          }
                          onClick={() => onRun(row.siteId)}
                        >
                          {row.lastStatus === "failed" ? t.retry : t.runNow}
                        </Button>
                        {row.lastSuccessAt !== null && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label={`${t.restore.button} ${row.siteName}`}
                            disabled={rowBusy || busy}
                            onClick={() => onRestore(row)}
                          >
                            {t.restore.button}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          </>
        )}
      </CardContent>
    </Card>
  );
}
