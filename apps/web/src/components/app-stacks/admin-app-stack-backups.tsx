"use client";

import { useEffect, useRef, useState } from "react";
import type { AdminAppStackBackupDto, AdminAppStackBackupsDto } from "@hosting-panel/contracts";
import { LocalTime, useTimeText } from "@/components/shared/local-time";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appStackBackupProblemText, appStackReadRefusalText, appStackRefusalText } from "./app-stack-view";

/** How often the page reads the list while an archive is being prepared, and how long it keeps doing so. */
export const ADMIN_BACKUPS_POLL_MS = 3_000;
export const ADMIN_BACKUPS_POLL_LIMIT_MS = 15 * 60_000;

const muted = "text-sm text-muted-foreground";

/** An archive is being prepared: the list is read again until it is not. */
export function adminAppStackBackupsBusy(data: AdminAppStackBackupsDto): boolean {
  return data.backups.some((b) => b.archive?.status === "preparing");
}

/** The list as it is while the request of one backup's archive is on its way: that archive preparing, the one kept before it released. */
export function withArchivePreparing(data: AdminAppStackBackupsDto, backupId: string): AdminAppStackBackupsDto {
  return {
    ...data,
    backups: data.backups.map(
      (b): AdminAppStackBackupDto => (b.id === backupId ? { ...b, archive: { status: "preparing", readyUntil: null, problem: null } } : { ...b, archive: null }),
    ),
  };
}

/**
 * The backups of one customer's application for the server administrator (#61, ADR-0038 K13): when, kind and
 * destination of each good one, and a download of its tar archive. Reading only: no backup and no restore starts here,
 * and the application is neither stopped nor changed. The archive is prepared on the server first; the page follows the
 * list until it is ready, then offers the file. `note` is what a download that ended before its first byte left in the address.
 */
export function AdminAppStackBackups({
  stackId,
  csrfToken,
  initial,
  note = null,
}: {
  stackId: string;
  csrfToken: string;
  /** The list as the server read it; null (a failed read) shows a sentence. */
  initial: AdminAppStackBackupsDto | null;
  note?: "gone" | "failed" | null;
}) {
  const m = useMessages();
  const t = m.admin.appStack.backups;
  const locale = useLocale();
  const keys = useRef<Record<string, string>>({});
  const [data, setData] = useState<AdminAppStackBackupsDto | null>(initial);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shownNote, setShownNote] = useState(note);
  const [slow, setSlow] = useState(false);
  const timeText = useTimeText(locale);

  const base = `/api/admin/app-stacks/${stackId}/backups`;
  const busy = data !== null && adminAppStackBackupsBusy(data);

  useEffect(() => {
    if (!busy || slow) return;
    const began = Date.now();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const res = await fetch(base, { cache: "no-store" });
        const body = await res.json().catch(() => null);
        if (stopped) return;
        if (res.ok && Array.isArray(body?.data?.backups)) setData(body.data as AdminAppStackBackupsDto);
        else if (res.status === 401 || res.status === 403) {
          setError(appStackReadRefusalText(m, res.status, body));
          return;
        }
      } catch {
        // A read that failed is read again within the bound.
      }
      if (stopped) return;
      if (Date.now() - began > ADMIN_BACKUPS_POLL_LIMIT_MS) {
        setSlow(true);
        return;
      }
      timer = setTimeout(() => void tick(), ADMIN_BACKUPS_POLL_MS);
    };
    timer = setTimeout(() => void tick(), ADMIN_BACKUPS_POLL_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [busy, slow, base, m]);

  if (data === null) return <p className={muted}>{t.loadError}</p>;
  if (!data.available) return <p className={muted}>{t.unavailable}</p>;
  if (data.backups.length === 0) return <p className={muted}>{t.none}</p>;

  async function prepare(backup: AdminAppStackBackupDto) {
    if (sending !== null || busy) return;
    const target = backup.destinations.find((d) => d.targetId === choice[backup.id]) ?? backup.destinations[0]!;
    // Only a backup with more than one copy names the one to read; the key follows what was asked.
    const body = backup.destinations.length > 1 ? { targetId: target.targetId } : {};
    setSending(backup.id);
    setError(null);
    setShownNote(null);
    setSlow(false);
    const sent = await keyedSend(keys.current, csrfToken, `download:${backup.id}:${target.targetId}`, "POST", `${base}/${backup.id}/download`, body);
    setSending(null);
    if (!sent.ok) {
      setError(appStackRefusalText(m, sent.code, sent.reason));
      return;
    }
    setData((prev) => (prev === null ? prev : withArchivePreparing(prev, backup.id)));
  }

  const shown = error ?? (shownNote === null ? null : shownNote === "gone" ? t.gone : t.fetchFailed);

  return (
    <div className="space-y-3">
      <p className={muted}>{t.hint}</p>
      {shown !== null && (
        <Alert variant={error === null && shownNote === "gone" ? "warning" : "destructive"} role="alert">
          <AlertDescription>{shown}</AlertDescription>
        </Alert>
      )}
      {slow && (
        <Alert variant="warning" role="status">
          <AlertDescription>{t.slow}</AlertDescription>
        </Alert>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colWhen}</TableHead>
            <TableHead>{t.colKind}</TableHead>
            <TableHead>{t.colDestination}</TableHead>
            <TableHead>{t.colArchive}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.backups.map((b) => {
            const date = timeText(b.startedAt);
            const archive = b.archive;
            return (
              <TableRow key={b.id}>
                <TableCell>
                  <LocalTime iso={b.startedAt} locale={locale} />
                </TableCell>
                <TableCell>{t.kind[b.kind]}</TableCell>
                <TableCell>{b.destinations.map((d) => d.name).join(", ")}</TableCell>
                <TableCell>
                  <div className="space-y-1.5">
                    {archive?.status === "preparing" && (
                      <p className={muted} role="status">
                        {t.preparing}
                      </p>
                    )}
                    {archive?.status === "ready" && (
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={`${base}/${encodeURIComponent(b.id)}/download`}
                          download
                          className={buttonVariants({ variant: "outline", size: "sm" })}
                          aria-label={format(t.fetchAria, { date })}
                        >
                          {t.fetch}
                        </a>
                        {archive.readyUntil !== null && <span className="text-xs text-muted-foreground">{format(t.readyUntil, { time: timeText(archive.readyUntil) })}</span>}
                      </div>
                    )}
                    {archive?.status === "failed" && (
                      <p className="text-xs text-destructive">
                        {format(t.failed, { reason: archive.problem === "no_space" ? t.noSpace : appStackBackupProblemText(m, archive.problem) })}
                      </p>
                    )}
                    {archive?.status !== "preparing" && archive?.status !== "ready" && (
                      <div className="flex flex-wrap items-center gap-2">
                        {b.destinations.length > 1 && (
                          <select
                            aria-label={t.copy}
                            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                            disabled={sending !== null}
                            value={choice[b.id] ?? b.destinations[0]!.targetId}
                            onChange={(e) => setChoice((prev) => ({ ...prev, [b.id]: e.target.value }))}
                          >
                            {b.destinations.map((d) => (
                              <option key={d.targetId} value={d.targetId}>
                                {d.name}
                              </option>
                            ))}
                          </select>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={sending !== null || busy}
                          aria-label={format(t.prepareAria, { date })}
                          onClick={() => void prepare(b)}
                        >
                          {t.prepare}
                        </Button>
                      </div>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {data.backups.length > 1 && <p className={muted}>{t.onlyOne}</p>}
    </div>
  );
}
