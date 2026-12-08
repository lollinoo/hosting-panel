"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  appStackTaskPrintedButNotKept,
  appStackTaskSlotAfter,
  type AppStackTaskDto,
  type AppStackTaskRunDto,
  type AppStackTaskSchedule,
  type AppStackTasksDto,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import type { Tone } from "@/components/ui/status-pill";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Label } from "@/components/ui/label";
import { formatTime, useReaderZone, zoneShown } from "@/components/shared/local-time";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appStackReadRefusalText, appStackRefusalText, wasReplay } from "./app-stack-view";

type Frequency = AppStackTaskSchedule["frequency"];
const FREQUENCIES: readonly Frequency[] = ["never", "hourly", "daily", "weekly"];
/** The tone of a run: waiting and running are work in progress; a run whose answer was lost is unknown, so a warning. */
export const RUN_STATUS_TONE: Readonly<Record<AppStackTaskRunDto["status"], Tone>> = {
  succeeded: "ok",
  queued: "busy",
  running: "busy",
  failed: "down",
  timed_out: "down",
  not_started: "down",
  unknown: "warn",
};

const utcHour = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
/** A UTC hour of today as the reader's local time (the choices of the form, which have no day of their own). */
function localHour(hour: number, locale: string): string {
  const date = new Date();
  date.setUTCHours(hour, 0, 0, 0);
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
}
/** A choice of the form: the UTC hour (its value), and the reader's local time beside it once the zone is known. */
function hourOptionText(t: Messages["apps"]["tasks"]["schedule"], hour: number, locale: string, mounted: boolean): string {
  return mounted ? format(t.hourOption, { utc: utcHour(hour), local: localHour(hour, locale) }) : format(t.hourOptionUtc, { utc: utcHour(hour) });
}

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
/** 1 (Monday) to 7 (Sunday). */
function weekdayName(m: Messages, weekday: number): string {
  return (m.apps.tasks.weekdays as Record<string, string>)[`d${String(weekday)}`] ?? "";
}
const SHORT_WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/**
 * The schedule in words: the day and the whole hour in UTC, the reference, and beside them the day and the hour of the
 * next time it runs in the reader's time zone. Both come from that one moment, so they belong together even when the
 * zone puts the hour on the other side of midnight, and the hour follows a change of clock between now and then.
 * `at` is for the tests: the moment taken as now and the zone (the browser's by default). `local: false` is what the
 * component passes until it is mounted in the browser: the server does not know the reader's zone, so the sentence
 * names the UTC day and hour alone, the same text on the server and in the browser's first render.
 */
export function appStackTaskScheduleText(
  m: Messages,
  schedule: AppStackTaskSchedule,
  locale: string,
  at: { now?: Date; timeZone?: string; local?: boolean } = {},
): string {
  const t = m.apps.tasks.schedule;
  if (schedule.frequency === "never") return t.never;
  if (schedule.frequency === "hourly") return t.hourly;
  const next = appStackTaskSlotAfter(schedule, at.now ?? new Date());
  if (next === null) return t.never;
  if (at.local === false) {
    return schedule.frequency === "daily"
      ? format(t.dailyUtc, { utc: utcHour(schedule.hourUtc) })
      : format(t.weeklyUtc, { utc: utcHour(schedule.hourUtc), day: weekdayName(m, schedule.weekday) });
  }
  const timeZone = at.timeZone;
  const hours = {
    utc: utcHour(schedule.hourUtc),
    local: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone }).format(next),
  };
  if (schedule.frequency === "daily") return format(t.daily, hours);
  const localDay = SHORT_WEEKDAYS.indexOf(new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(next)) + 1;
  return format(t.weekly, { ...hours, day: weekdayName(m, schedule.weekday), localDay: weekdayName(m, localDay) });
}

/** The choice of the form as a schedule: a field the frequency does not use is left out. */
export function appStackTaskScheduleOf(frequency: Frequency, hourUtc: number, weekday: number): AppStackTaskSchedule {
  if (frequency === "daily") return { frequency, hourUtc };
  if (frequency === "weekly") return { frequency, weekday, hourUtc };
  return { frequency };
}

/**
 * Scheduled tasks (ADR-0042): what the application's template lets its customer run. The customer sees a name, when it
 * runs by itself and how the last runs went; nothing here shows or sends what the task executes.
 */
export function AppStackTasks({
  orgId,
  stackId,
  csrfToken,
  initial,
  run,
  canControl,
}: {
  orgId: string;
  stackId: string;
  csrfToken: string;
  initial: AppStackTaskDto[];
  /** Whether a run can be asked now, as the server read it with the list (the page asks again after every change). */
  run: AppStackTasksDto["run"];
  /**
   * The caller holds `app.control` on this application (`can.control` of its detail). Without it the panel only reads: the run
   * and the schedule are refused whatever `run` says, so neither button nor form is offered. `run` keeps its own meaning (the state).
   */
  canControl: boolean;
}) {
  const m = useMessages();
  const t = m.apps.tasks;
  const locale = useLocale();
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const [tasks, setTasks] = useState<AppStackTaskDto[]>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The task whose schedule is being changed, and the choice so far. */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ frequency: Frequency; hourUtc: number; weekday: number }>({ frequency: "never", hourUtc: 3, weekday: 1 });
  /** The task whose last runs are shown; null rows = not loaded yet. */
  const [shown, setShown] = useState<string | null>(null);
  const [runs, setRuns] = useState<AppStackTaskRunDto[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  // The panel keeps one list for every task: an answer is stored only when no task was opened or closed since it was asked for.
  const newestRead = useRef(0);
  // router.refresh() keeps client state: take the fresh server rows (a run that ended, a time that passed).
  useEffect(() => {
    setTasks(initial);
  }, [initial]);
  // The API replays a key it knows forever, so a key kept after a lost reply serves only a retry the page has not moved on
  // from: once the rows show another newest run (the earlier request's own, or any other), the next request is a new one and
  // sends a new key (issue #460). The same rows again, as a refresh gives them, change nothing.
  const newestRuns = initial.map((task) => `${task.key}:${task.lastRun?.id ?? ""}`).join(" ");
  // Emptied, not replaced: a send already out settles in the holder the next send reads.
  useEffect(() => {
    for (const name of Object.keys(keys.current)) delete keys.current[name];
  }, [newestRuns]);
  const base = `/api/bff/orgs/${orgId}/app-stacks/${stackId}/tasks`;
  // The rule of the other panels: UTC and named on the server and in the browser's first render, then the reader's zone.
  // The schedule sentence and the hour choices follow it: no local hour until the zone is known.
  const mounted = useReaderZone();
  const when = (iso: string) => formatTime(iso, locale, zoneShown(mounted));

  async function send(name: string, method: string, url: string, body: object, done: string): Promise<unknown> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    setNotice(null);
    const sent = await keyedSend(keys.current, csrfToken, name, method, url, body);
    setBusy(false);
    if (!sent.ok) {
      setError(appStackRefusalText(m, sent.code, sent.reason));
      return null;
    }
    // A key the API already knew started nothing: say the earlier request was accepted, not that this one started.
    setNotice(wasReplay(sent.data) ? t.alreadyAccepted : done);
    router.refresh();
    return (sent.data as { data?: unknown } | null)?.data ?? {};
  }

  async function runNow(taskKey: string) {
    await send(`run:${taskKey}`, "POST", `${base}/${encodeURIComponent(taskKey)}/runs`, {}, t.accepted);
  }

  function edit(task: AppStackTaskDto) {
    const s = task.schedule;
    setDraft({ frequency: s.frequency, hourUtc: "hourUtc" in s ? s.hourUtc : 3, weekday: "weekday" in s ? s.weekday : 1 });
    setEditing(task.key);
  }

  async function save(e: React.FormEvent, taskKey: string) {
    e.preventDefault();
    const schedule = appStackTaskScheduleOf(draft.frequency, draft.hourUtc, draft.weekday);
    const data = await send(`schedule:${taskKey}`, "PUT", `${base}/${encodeURIComponent(taskKey)}/schedule`, schedule, t.saved);
    if (data === null) return;
    const list = (data as { tasks?: unknown }).tasks;
    if (Array.isArray(list)) setTasks(list as AppStackTaskDto[]);
    setEditing(null);
  }

  async function toggleRuns(taskKey: string) {
    // Closing the runs counts too: an answer still on its way belongs to a task that is no longer shown.
    const read = ++newestRead.current;
    if (shown === taskKey) {
      setShown(null);
      return;
    }
    setShown(taskKey);
    setRuns(null);
    setRunsError(null);
    try {
      const res = await fetch(`${base}/${encodeURIComponent(taskKey)}/runs`, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      if (newestRead.current !== read) return;
      if (res.ok && Array.isArray(body?.data?.runs)) setRuns(body.data.runs as AppStackTaskRunDto[]);
      else setRunsError(appStackReadRefusalText(m, res.status, body) ?? t.runs.error);
    } catch {
      if (newestRead.current === read) setRunsError(t.runs.error);
    }
  }

  const colSpan = 4;
  return (
    <Panel title={m.apps.detail.section.tasks} description={t.intro}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colTask}</TableHead>
            <TableHead className="hidden sm:table-cell">{t.colSchedule}</TableHead>
            <TableHead>{t.colLast}</TableHead>
            <TableHead className="w-12 text-right">
              <span className="sr-only">{t.colActions}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tasks.map((task) => {
            const id = `app-task-${task.key}`;
            const last = task.lastRun;
            // Busy because of a run of its own, queued or running, is already told by its status: no second sentence.
            const own = last?.status === "queued" || last?.status === "running";
            const offReason = run.reason === null || (run.reason === "busy" && own) ? null : t.runOff[run.reason];
            const open = (canControl && editing === task.key) || shown === task.key;
            return (
              <Fragment key={task.key}>
                <TableRow className={open ? "border-b-0" : undefined}>
                  <TableCell>
                    <div className="space-y-1">
                      <h3 className="font-medium">{task.label}</h3>
                      {task.description !== "" && <p className="text-muted">{task.description}</p>}
                      {canControl && offReason !== null && (
                        <p id={`${id}-run-off`} className="text-muted">
                          {offReason}
                        </p>
                      )}
                      <p className="text-muted sm:hidden">{appStackTaskScheduleText(m, task.schedule, locale, { local: mounted })}</p>
                    </div>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <div className="space-y-1">
                      <p>{appStackTaskScheduleText(m, task.schedule, locale, { local: mounted })}</p>
                      {task.nextRunAt && <p className="text-muted">{format(t.next, { date: when(task.nextRunAt) })}</p>}
                      {task.skipped && (
                        <p className="text-muted">
                          {format(task.skipped.pending && task.skipped.reason !== "missed" ? t.waiting[task.skipped.reason] : t.skipped[task.skipped.reason], {
                            date: when(task.skipped.at),
                          })}
                        </p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    {last === null ? (
                      <p className="text-muted">{t.never}</p>
                    ) : (
                      <div className="space-y-1">
                        <Badge variant={RUN_STATUS_TONE[last.status]}>{t.status[last.status]}</Badge>
                        <p className="text-muted tabular-nums">
                          {format(t.last, { status: t.trigger[last.trigger], date: when(last.endedAt ?? last.startedAt ?? last.requestedAt) })}
                        </p>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="w-12 text-right">
                    <RowActions label={format(t.actionsFor, { name: task.label })}>
                      {canControl && (
                        <RowActionsItem icon={ACTION_ICON.start} disabled={busy || !run.allowed} onSelect={() => void runNow(task.key)}>
                          {t.runNow}
                        </RowActionsItem>
                      )}
                      {canControl && (
                        <RowActionsItem icon={ACTION_ICON.edit} disabled={busy} onSelect={() => (editing === task.key ? setEditing(null) : edit(task))}>
                          {t.schedule.change}
                        </RowActionsItem>
                      )}
                      <RowActionsItem icon={ACTION_ICON.logs} onSelect={() => void toggleRuns(task.key)}>
                        {shown === task.key ? t.runs.hide : t.runs.show}
                      </RowActionsItem>
                    </RowActions>
                  </TableCell>
                </TableRow>
                {open && (
                  <TableRow>
                    <TableCell colSpan={colSpan}>
                      <div className="space-y-3">
                        {canControl && editing === task.key && (
                          <form onSubmit={(e) => save(e, task.key)} className="flex flex-wrap items-end gap-3">
                            <div className="space-y-1.5">
                              <Label htmlFor={`${id}-frequency`}>{t.schedule.frequency}</Label>
                              <NativeSelect
                                id={`${id}-frequency`}
                                value={draft.frequency}
                                onChange={(e) => setDraft({ ...draft, frequency: e.target.value as Frequency })}
                              >
                                {FREQUENCIES.map((f) => (
                                  <option key={f} value={f}>
                                    {t.schedule.option[f]}
                                  </option>
                                ))}
                              </NativeSelect>
                            </div>
                            {draft.frequency === "weekly" && (
                              <div className="space-y-1.5">
                                <Label htmlFor={`${id}-weekday`}>{t.schedule.weekday}</Label>
                                <NativeSelect
                                  id={`${id}-weekday`}
                                  value={draft.weekday}
                                  onChange={(e) => setDraft({ ...draft, weekday: Number(e.target.value) })}
                                >
                                  {WEEKDAYS.map((day) => (
                                    <option key={day} value={day}>
                                      {weekdayName(m, day)}
                                    </option>
                                  ))}
                                </NativeSelect>
                              </div>
                            )}
                            {(draft.frequency === "daily" || draft.frequency === "weekly") && (
                              <div className="space-y-1.5">
                                <Label htmlFor={`${id}-hour`}>{t.schedule.hour}</Label>
                                <NativeSelect
                                  id={`${id}-hour`}
                                  value={draft.hourUtc}
                                  onChange={(e) => setDraft({ ...draft, hourUtc: Number(e.target.value) })}
                                >
                                  {Array.from({ length: 24 }, (_, h) => (
                                    <option key={h} value={h}>
                                      {hourOptionText(t.schedule, h, locale, mounted)}
                                    </option>
                                  ))}
                                </NativeSelect>
                              </div>
                            )}
                            <Button type="submit" disabled={busy}>
                              {t.schedule.save}
                            </Button>
                            <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(null)}>
                              {m.apps.actions.cancel}
                            </Button>
                          </form>
                        )}
                        {shown === task.key && (
                          <div className="space-y-2">
                            {runsError && (
                              <Alert variant="destructive" role="alert">
                                <AlertDescription>{runsError}</AlertDescription>
                              </Alert>
                            )}
                            {runs === null && !runsError && (
                              <p role="status" className="text-muted">
                                {t.runs.loading}
                              </p>
                            )}
                            {runs !== null && runs.length === 0 && <p className="text-muted">{t.runs.empty}</p>}
                            {runs !== null && runs.length > 0 && (
                              <ol className="space-y-2">
                                {runs.map((run) => (
                                  <li key={run.id} className="space-y-1 rounded-md border p-2">
                                    <p className="flex flex-wrap items-center gap-2">
                                      <Badge variant={RUN_STATUS_TONE[run.status]}>{t.status[run.status]}</Badge>
                                      <time dateTime={run.requestedAt} className="tabular-nums">
                                        {when(run.requestedAt)}
                                      </time>
                                      <span className="text-muted">{t.trigger[run.trigger]}</span>
                                    </p>
                                    {run.problem && <p>{t.problem[run.problem]}</p>}
                                    {appStackTaskPrintedButNotKept(run) ? (
                                      <p className="text-muted">{t.runs.notKept}</p>
                                    ) : run.output !== "" ? (
                                      <>
                                        <p className="text-muted">{t.runs.output}</p>
                                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-2 p-2 font-mono text-caption">{run.output}</pre>
                                        {run.outputTruncated && <p className="text-caption text-muted">{t.runs.truncated}</p>}
                                      </>
                                    ) : (
                                      run.endedAt !== null && run.status !== "not_started" && <p className="text-muted">{t.runs.noOutput}</p>
                                    )}
                                  </li>
                                ))}
                              </ol>
                            )}
                          </div>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
      {(notice || error) && (
        <div className="space-y-2 border-t border-border-soft px-5 py-3">
          {notice && (
            <p role="status" className="text-body">
              {notice}
            </p>
          )}
          {error && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>
      )}
    </Panel>
  );
}
