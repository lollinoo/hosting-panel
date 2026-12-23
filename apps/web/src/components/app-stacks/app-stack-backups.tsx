"use client";

import { CloudConnections } from "@/components/cloud-connections";
import { useVisitPath } from "@/components/customer/visit-path";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  APP_STACK_PRE_RESTORE_BACKUPS_KEPT,
  MANUAL_BACKUPS_KEPT,
  appStackBackupEnqueueTarget,
  type AppStackAllowedAction,
  type AppStackBackupDto,
  type AppStackBackupScheduleDto,
  type AppStackBackupsDto,
  type AppStackStatus,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { CatalogSection } from "@/components/ui/catalog";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { ToggleSwitch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Tone } from "@/components/ui/status-pill";
import { LocalTime, useTimeText } from "@/components/shared/local-time";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatSize } from "@/lib/file-browser";
import { keyedSend } from "@/lib/keyed-send";
import { appStackBackupProblemText, appStackRefusalText, appStackRestoreRefusalText, wasReplay } from "./app-stack-view";

export const APP_STACK_BACKUP_STATUS_TONE: Readonly<Record<AppStackBackupDto["status"], Tone>> = {
  running: "busy",
  succeeded: "ok",
  partial: "warn",
  failed: "down",
};

const muted = "text-body text-muted";
/** The padding of a panel body that holds text rather than a table. */
const BODY = "px-5 py-4";

/** The night of a skip is a day of the run, not a moment: the same date in every zone, with no time. */
export function appStackBackupNightText(night: string, locale: string): string {
  const day = new Date(`${night}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return night;
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(day);
}

export function canConfirmRestore(typed: string, name: string, busy: boolean): boolean {
  return typed === name && !busy;
}

/** What the detail says of the application now: its list (`allowedActions`), an operation holding it, its status. */
export type AppStackBackupOffer = {
  actions?: readonly AppStackAllowedAction[];
  /** An operation holds the application: the customer's own or work of the platform. */
  busy: boolean;
  /** The status shown. */
  status: AppStackStatus;
  /** It reads `unknown` only because the components could not be read lately; the stored status is another. */
  stale: boolean;
};

/**
 * Why a backup or a restore cannot be asked now, or null when it can: the backups' own reason first, then the
 * detail's list, never the status shown (issue #106). The line says only what is true: an operation holds the
 * application, or its status refuses (the one shown is the stored one unless the reading is stale), else the caller
 * may not. A refusal only the request knows (the hourly limit) is said when the request answers.
 */
export function appStackBackupBlock(
  m: Messages,
  backups: AppStackBackupsDto,
  kind: "stack.backup" | "stack.restore",
  offer: AppStackBackupOffer,
): string | null {
  if (backups.unavailableReason !== null) return m.apps.backups.unavailable[backups.unavailableReason];
  // No list (an API older than the page): nothing is offered.
  if ((offer.actions ?? []).includes(kind)) return null;
  if (offer.busy) return m.apps.backups.busy;
  if (!offer.stale && appStackBackupEnqueueTarget(offer.status) === null) {
    return format(m.apps.reasons.status, { status: m.apps.status[offer.status] });
  }
  return m.apps.backups.notAllowed;
}

/**
 * The manual confirmation and nightly switch explain when the application stops. A 202 refreshes the
 * server's list to follow the operation. No destination, path or snapshot is shown.
 */
export function AppStackBackups({
  orgId,
  stackId,
  csrfToken,
  stackName,
  status,
  stale,
  actions,
  busy: held,
  backups,
  database = false,
  linkedDatabases = false,
  schedule = null,
}: {
  orgId: string;
  stackId: string;
  csrfToken: string;
  stackName: string;
  status: AppStackStatus;
  stale: boolean;
  /** `allowedActions` of the detail: the buttons follow it, never the status shown. */
  actions?: readonly AppStackAllowedAction[];
  busy: boolean;
  backups: AppStackBackupsDto | null;
  /** The application is a database (`isDatabase` of its detail): the texts name its connected applications, not web addresses. */
  database?: boolean;
  /** It uses at least one database (`hasLinkedDatabases`): their data are in no backup of this application (issue #269). */
  linkedDatabases?: boolean;
  /** The nightly switch as the server read it; null (an older API, a failed read) shows no switch. */
  schedule?: AppStackBackupScheduleDto | null;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.apps.backups;
  const locale = useLocale();
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // After the state above: the hook order, and so the slots a test presets, stay as they were.
  const timeText = useTimeText(locale);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  // The earlier request was already accepted (a replay): said beside the list, where the dialog that asked is gone.
  const [notice, setNotice] = useState<string | null>(null);
  // The API replays a key it knows forever, so a key kept after a lost reply serves only a retry the page has not moved on
  // from: once the status or the list shows work done (a backup that began or ended, a restore that ended), the next
  // request is a new one and sends a new key (issue #460). The same list again, as a refresh gives it, changes nothing.
  const progress = backups?.backups.map((b) => `${b.id}.${b.status}.${b.restore?.status ?? ""}`).join(" ") ?? "";
  // Emptied, not replaced: a send already out settles in the holder the next send reads.
  useEffect(() => {
    for (const name of Object.keys(keys.current)) delete keys.current[name];
  }, [status, progress]);

  const cloud = !visitPath && <CloudConnections csrfToken={csrfToken} orgId={orgId} stackId={stackId} />;
  const title = m.apps.detail.section.backups;
  if (backups === null) return <CatalogSection title={title}><p className={`${BODY} ${muted}`}>{m.apps.detail.sectionError}</p></CatalogSection>;
  // Nothing to list and nothing to offer: one sentence says why.
  if (backups.unavailableReason !== null && backups.backups.length === 0) {
    return <CatalogSection title={title}>{cloud}<p className={`${BODY} ${muted}`}>{t.unavailable[backups.unavailableReason]}</p></CatalogSection>;
  }

  const when = (iso: string) => <LocalTime iso={iso} locale={locale} />;
  // A database's own page never says it: its data are in its own backups.
  const otherData = linkedDatabases && !database ? ` ${t.linkedDatabases}` : "";
  const offer = { actions, busy: held, status, stale };
  const block = appStackBackupBlock(m, backups, "stack.backup", offer);
  const restoreBlock = appStackBackupBlock(m, backups, "stack.restore", offer);
  const line = block ?? restoreBlock;
  const base = `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}/backups`;
  const source = backups.backups.find((b) => b.id === restoring);
  // A restore left the data half written: the server names the safety backup that holds them whole.
  const goBack = backups.goBackTo === null ? undefined : backups.backups.find((b) => b.id === backups.goBackTo);

  function show(backupId: string | null) {
    setTyped("");
    setError(null);
    setCreating(backupId === null);
    setRestoring(backupId);
  }

  function close() {
    if (busy) return;
    setCreating(false);
    setRestoring(null);
  }

  async function send(name: string, url: string, body: object) {
    if (notice !== null) setNotice(null);
    setBusy(true);
    setError(null);
    const sent = await keyedSend(keys.current, csrfToken, name, "POST", url, body);
    setBusy(false);
    if (!sent.ok) {
      setError((restoring === null ? appStackRefusalText : appStackRestoreRefusalText)(m, sent.code, sent.reason));
      return;
    }
    setCreating(false);
    setRestoring(null);
    if (wasReplay(sent.data)) setNotice(t.alreadyAccepted);
    router.refresh();
  }

  /** The switch is the server's: it answers with the new state and the page is read again, nothing is kept here. */
  async function changeSchedule(enabled: boolean) {
    if (busy) return;
    setBusy(true);
    setScheduleError(null);
    const sent = await keyedSend(keys.current, csrfToken, "schedule", "PUT", `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}/backup-schedule`, { enabled });
    setBusy(false);
    if (!sent.ok) {
      setScheduleError(appStackRefusalText(m, sent.code, sent.reason));
      return;
    }
    router.refresh();
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    await send("create", base, {});
  }

  async function restore(e: React.FormEvent) {
    e.preventDefault();
    if (!source || !canConfirmRestore(typed, stackName, busy)) return;
    // One key per backup: a retry after a lost answer replays, another backup is another request.
    await send(`restore:${source.id}`, `${base}/${source.id}/restore`, { confirmName: typed });
  }

  const failure = error && (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );

  const withMenu = backups.backups.some((b) => b.restorable);
  const copyNote = backups.liveCopy ? t.liveNote : database ? t.stopNoteDatabase : t.stopNote;
  const nightly = backups.liveCopy ? t.schedule.live : database ? t.schedule.onDatabase : t.schedule.on;
  return (
    <CatalogSection
      title={title}
      actions={
        <Button type="button" disabled={block !== null} aria-describedby={block !== null ? "app-backup-block" : undefined} onClick={() => show(null)}>
          <ACTION_ICON.backup aria-hidden />
          {t.create}
        </Button>
      }
    >
      <div className={`space-y-3 ${BODY}`}>
        {cloud}
        <p className={muted}>{`${t.intro}${otherData}`}</p>
        <p className={muted}>{copyNote}</p>
        {line !== null && (
          <p id="app-backup-block" className={muted}>
            {line}
          </p>
        )}
        {notice !== null && (
          <p role="status" className="text-body">
            {notice}
          </p>
        )}
        {schedule !== null && (
          <div className="space-y-1 rounded-lg border border-border bg-surface-2 px-4 py-3">
            <ToggleSwitch
              id="app-backup-schedule"
              checked={schedule.enabled}
              disabled={!schedule.canChange || busy}
              ariaDescribedBy="app-backup-schedule-note"
              label={t.schedule.label}
              description={schedule.enabled ? format(nightly, { kept: MANUAL_BACKUPS_KEPT }) : t.schedule.off}
              onChange={(next) => void changeSchedule(next)}
            />
            <p id="app-backup-schedule-note" className="sr-only">
              {schedule.enabled ? format(nightly, { kept: MANUAL_BACKUPS_KEPT }) : t.schedule.off}
            </p>
            {!schedule.canChange && <p className={muted}>{t.schedule.notAllowed}</p>}
            {schedule.lastSkip !== null && (
              <p className={muted}>
                {format(t.schedule.lastSkip, { night: appStackBackupNightText(schedule.lastSkip.night, locale), reason: t.schedule.skip[schedule.lastSkip.reason] })}
              </p>
            )}
            {scheduleError && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{scheduleError}</AlertDescription>
              </Alert>
            )}
          </div>
        )}
        {goBack && (
          <Alert variant="warning" role="status">
            <AlertDescription>{format(t.restoreFailedNote, { date: timeText(goBack.startedAt) })}</AlertDescription>
          </Alert>
        )}
        {backups.backups.length === 0 && <p className={muted}>{t.none}</p>}
      </div>
      {backups.backups.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-right">{t.colWhen}</TableHead>
              <TableHead className="hidden sm:table-cell">{t.colKind}</TableHead>
              <TableHead>{t.colStatus}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{t.colSize}</TableHead>
              {withMenu && (
                <TableHead className="w-12 text-right">
                  <span className="sr-only">{t.colActions}</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {backups.backups.map((b) => {
              const good = b.copies.filter((c) => c.status === "succeeded").length;
              const failedCopy = b.copies.find((c) => c.status === "failed");
              return (
                <TableRow key={b.id}>
                  <TableCell className="text-right tabular-nums">
                    <span className="font-medium">{when(b.startedAt)}</span>
                    <span className="block text-muted sm:hidden">{t.kind[b.kind]}</span>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">{t.kind[b.kind]}</TableCell>
                  <TableCell>
                    <div className="space-y-1">
                      <Badge variant={APP_STACK_BACKUP_STATUS_TONE[b.status]}>{t.status[b.status]}</Badge>
                      {b.copies.length > 1 && <p className="text-muted">{format(t.copies, { good, total: b.copies.length })}</p>}
                      {b.sourceStackName && <p className="text-muted break-words">{format(m.apps.recovery.from, { name: b.sourceStackName })}</p>}
                      {b.incompleteData && <p className="text-muted">{t.incompleteNote}</p>}
                      {b.status === "failed" && <p className="text-down">{appStackBackupProblemText(m, b.problem)}</p>}
                      {b.status === "partial" && (
                        <p className="text-muted">
                          {t.partialNote} {appStackBackupProblemText(m, failedCopy?.problem ?? b.problem)}
                        </p>
                      )}
                      {b.restore && (
                        <p className={b.restore.status === "failed" ? "text-down" : "text-muted"}>
                          {t.lastRestore[b.restore.status]}
                          {b.restore.at && <> · {when(b.restore.at)}</>}
                        </p>
                      )}
                      {b.restore?.status === "failed" && <p className="text-muted">{appStackBackupProblemText(m, b.restore.problem)}</p>}
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">{b.sizeBytes !== null && formatSize(b.sizeBytes, locale)}</TableCell>
                  {withMenu && (
                    <TableCell className="w-12 text-right">
                      {b.restorable && (
                        <RowActions label={format(t.actionsFor, { date: timeText(b.startedAt) })}>
                          <RowActionsItem
                            icon={ACTION_ICON.restore}
                            disabled={restoreBlock !== null}
                            aria-describedby={restoreBlock !== null ? "app-backup-block" : undefined}
                            onSelect={() => show(b.id)}
                          >
                            {t.restore}
                          </RowActionsItem>
                        </RowActions>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <p className={`border-t border-border-soft ${BODY} ${muted}`}>{format(t.keptNote, { kept: MANUAL_BACKUPS_KEPT, safety: APP_STACK_PRE_RESTORE_BACKUPS_KEPT })}</p>
      <Dialog open={creating} onOpenChange={(o) => !o && close()}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <form onSubmit={create} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t.createTitle}</DialogTitle>
              <DialogDescription>{backups.liveCopy ? t.liveNote : database ? t.createBodyDatabase : t.createBody}</DialogDescription>
            </DialogHeader>
            {failure}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={close}>
                {m.apps.actions.cancel}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t.starting : t.createConfirm}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={source !== undefined} onOpenChange={(o) => !o && close()}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          {source && (
            <form onSubmit={restore} className="space-y-4">
              <DialogHeader>
                <DialogTitle>{t.restoreTitle}</DialogTitle>
                <DialogDescription>
                  {source.sourceStackName && `${format(m.apps.recovery.from, { name: source.sourceStackName })} `}
                  {format(database ? t.restoreBodyDatabase : t.restoreBody, { date: timeText(source.startedAt) })}
                  {/* Data added after this backup (ADR-0038 K5) is not written back: the customer is told it stays as it is. */}
                  {source.lacksCurrentData && ` ${database ? t.restoreLacksDataDatabase : t.restoreLacksData}`}
                  {otherData}
                </DialogDescription>
              </DialogHeader>
              <p className={muted}>{t.restoreFailNote}</p>
              <div className="space-y-1.5">
                <Label htmlFor="app-restore-name">{format(t.typeName, { name: stackName })}</Label>
                <Input id="app-restore-name" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" readOnly={busy} />
              </div>
              {failure}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={busy} onClick={close}>
                  {m.apps.actions.cancel}
                </Button>
                <Button type="submit" variant="destructive" disabled={!canConfirmRestore(typed, stackName, busy)}>
                  {busy ? t.starting : t.restoreConfirm}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </CatalogSection>
  );
}
