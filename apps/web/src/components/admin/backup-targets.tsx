"use client";
import { BackupSchedule } from "@/components/backup-schedule";

import { CloudConnections } from "@/components/cloud-connections";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AdminBackupTargetDto, BackupProblem, BackupTargetsDto, HostDto } from "@hosting-panel/contracts";
import { backupProblemText, formatDateTime } from "@/components/admin/backup-settings-lib";
import {
  isSitePlacementError,
  schedulableWorkerHosts,
} from "@/components/admin/site-placement-select";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Facts } from "@/components/ui/facts";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatAdminErrorText, resolveAdminApiError } from "@/lib/admin-api-error";
import { formatSize } from "@/lib/file-browser";
import { keyedSend } from "@/lib/keyed-send";

const BASE = "/api/admin/backup-targets";
/** The same floor the health alert uses (apps/api admin-health.service): under 1 GiB or a tenth of the disk. */
const LOW_SPACE_FLOOR_BYTES = 1024 ** 3;

type LastTest = AdminBackupTargetDto["lastTest"];

/** A row can be deleted only when no copy and no application's choice references it and it is not the original settings. */
export function canDeleteTarget(target: AdminBackupTargetDto): boolean {
  return !target.legacy && target.usage.copies === 0 && target.usage.applications === 0;
}

export function isLowSpace(test: LastTest): boolean {
  if (!test || test.availableBytes === null || test.totalBytes === null) return false;
  return test.availableBytes < Math.max(LOW_SPACE_FLOOR_BYTES, test.totalBytes / 10);
}

/** The last test of a destination in words: never tested, passed, or failed with its problem. */
export function targetTestText(m: Messages, target: AdminBackupTargetDto, locale: string): string {
  const s = m.admin.backups.targets.state;
  const test = target.lastTest;
  if (!test) return s.neverTested;
  const when = formatDateTime(test.at, locale);
  return test.outcome === "ok"
    ? format(s.testOk, { when })
    : `${format(s.testFailed, { when })} ${backupProblemText(m.admin.backups, test.problem)}`;
}

/** The state of a row in words: archived, enabled or disabled, and the last test with its problem. */
export function targetStateText(m: Messages, target: AdminBackupTargetDto, locale: string): string {
  const s = m.admin.backups.targets.state;
  if (target.archivedAt) return s.archived;
  return `${target.enabled ? s.enabled : s.disabled} · ${targetTestText(m, target, locale)}`;
}

/** The word and the tone of a destination's pill: only an enabled, live one is green. */
function targetState(m: Messages, target: AdminBackupTargetDto): { tone: Tone; label: string } {
  const s = m.admin.backups.targets.state;
  if (target.archivedAt) return { tone: "idle", label: s.archived };
  return target.enabled ? { tone: "ok", label: s.enabled } : { tone: "idle", label: s.disabled };
}

export function targetErrorText(
  m: Messages,
  code: string,
  reason?: string,
  details?: readonly { readonly field?: string; readonly reason?: string; readonly message?: string }[],
  apiMessage?: string,
): string {
  if (code === "BACKUP_TARGET_IN_USE") return m.admin.backups.targets.inUse;
  // Another tab added the local destination first: nothing is highlighted, the page only needs to be read again.
  if (code === "VALIDATION_ERROR" && reason === "local_target_exists") return m.admin.backups.targets.local.alreadyExists;
  if (
    code === "NODE_TUNNEL_OFFLINE" ||
    reason === "node_tunnel_offline" ||
    reason === "local_target_host_mismatch" ||
    (details !== undefined && isSitePlacementError(code, details)) ||
    (reason !== undefined && Object.hasOwn(m.admin.hosts.errors, reason))
  ) {
    const errDetails = details?.length ? details : reason ? [{ reason }] : [];
    const resolved = resolveAdminApiError(m, {
      error: {
        code,
        ...(apiMessage !== undefined ? { message: apiMessage } : {}),
        details: errDetails,
      },
    });
    return formatAdminErrorText(resolved);
  }
  return code ? errorMessage(m, code) : m.admin.backups.targets.saveFailed;
}

/** Formats an inline notice for a non-persisted remote worker S3 probe result. */
function remoteTestNotice(
  m: Messages,
  hostname: string,
  payload: unknown,
): { ok: boolean; text: string } {
  const result = (payload as { data?: { outcome?: unknown; problem?: unknown } } | null)?.data;
  if (result?.outcome === "ok") {
    return {
      ok: true,
      text: format(m.admin.backups.multiNode.testRemoteOk, { hostname }),
    };
  }
  if (result?.outcome === "failed") {
    const problemKey =
      typeof result.problem === "string" && Object.hasOwn(m.admin.backups.problem, result.problem)
        ? (result.problem as BackupProblem)
        : null;
    const reason = backupProblemText(m.admin.backups, problemKey);
    return {
      ok: false,
      text: format(m.admin.backups.multiNode.testRemoteFailed, { hostname, reason }),
    };
  }
  return { ok: false, text: m.admin.backups.targets.test.ambiguous };
}

type Pending = { kind: "archive" | "delete" | "initialise"; target: AdminBackupTargetDto };

/** All backup destinations, with the switches, archive, delete and the local-destination panel. */
export function BackupTargets({
  csrfToken,
  initial,
  localAvailable,
  hosts = [],
}: {
  csrfToken: string;
  initial: BackupTargetsDto;
  localAvailable: boolean;
  hosts?: readonly HostDto[];
}) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const t = m.admin.backups.targets;
  const ArchiveIcon = ACTION_ICON.archive;
  const DeleteIcon = ACTION_ICON.delete;
  const InitialiseIcon = ACTION_ICON.apply;
  const CheckIcon = ACTION_ICON.check;
  const keys = useRef<Record<string, string>>({});
  const busyRef = useRef(false);
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [name, setName] = useState(t.local.defaultName);
  const [testHostId, setTestHostId] = useState("");

  async function reload() {
    try {
      const res = await fetch(BASE, { headers: { Accept: "application/json" } });
      const body = (await res.json().catch(() => null)) as { data?: BackupTargetsDto } | null;
      if (res.ok && body?.data) {
        setData(body.data);
        // The settings panel above reads the same list (its banner and buttons): the page gives it the new one.
        router.refresh();
        return;
      }
    } catch {
      /* fall through to a server refresh */
    }
    router.refresh();
  }

  /** One mutation at a time; the list is read again afterwards so the rows always show the server's truth. */
  async function run(
    action: string,
    method: string,
    url: string,
    body: unknown,
    done: string | null,
    options?: {
      readonly onSuccess?: (payload: unknown) => { ok: boolean; text: string } | null;
      readonly skipReload?: boolean;
    },
  ) {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(action);
    setNotice(null);
    const sent = await keyedSend(keys.current, csrfToken, action, method, url, body);
    busyRef.current = false;
    setBusy(null);
    if (!sent.ok) {
      if (sent.code === "NODE_TUNNEL_OFFLINE") delete keys.current[action];
      if (sent.reason === "host_not_found") router.refresh();
      // A test whose result is not known: the answer was lost (no code) or the API could not tell (OPERATION_AMBIGUOUS).
      const unknown = action.startsWith("test:") && (sent.code === "" || sent.code === "OPERATION_AMBIGUOUS");
      setNotice({
        ok: false,
        text: unknown ? t.test.ambiguous : targetErrorText(m, sent.code, sent.reason, sent.details, sent.apiMessage),
      });
      return false;
    }
    if (options?.onSuccess) {
      setNotice(options.onSuccess(sent.data));
    } else {
      setNotice(done === null ? null : { ok: true, text: done });
    }
    if (!options?.skipReload) {
      await reload();
    }
    return true;
  }

  const patch = (target: AdminBackupTargetDto, body: Record<string, unknown>, done = t.saved) =>
    run(`patch:${target.id}`, "PATCH", `${BASE}/${target.id}`, body, done);

  async function confirm() {
    if (!pending) return;
    const { kind, target } = pending;
    // A refusal keeps its sentence on the page; the dialog closes either way.
    if (kind === "archive") await patch(target, { archived: true }, t.archive.done);
    else if (kind === "delete") await run(`delete:${target.id}`, "DELETE", `${BASE}/${target.id}`, undefined, t.delete.done);
    else await run(`init:${target.id}`, "POST", `${BASE}/${target.id}/initialize`, {}, t.local.initialiseDone);
    setPending(null);
  }

  const live = data.targets.filter((x) => !x.archivedAt);
  const local = live.find((x) => x.kind === "local") ?? null;
  const liveS3 = live.filter((x) => x.kind === "s3");
  const remoteWorkerHosts = schedulableWorkerHosts(hosts).filter((h) => h.transportMode === "remote-outbound");
  const showRemoteS3Test = remoteWorkerHosts.length > 0 && liveS3.length > 0;
  const effectiveTestHostId = remoteWorkerHosts.some((h) => h.id === testHostId) ? testHostId : "";
  const dialog = pending && {
    archive: { title: format(t.archive.title, { name: pending.target.name }), body: t.archive.body, confirm: t.archive.confirm, cancel: t.archive.cancel },
    delete: { title: format(t.delete.title, { name: pending.target.name }), body: t.delete.body, confirm: t.delete.confirm, cancel: t.delete.cancel },
    initialise: { title: t.local.initialiseTitle, body: t.local.initialiseBody, confirm: t.local.initialiseConfirm, cancel: t.local.initialiseCancel },
  }[pending.kind];

  return (
    <div className="space-y-6">
      <CloudConnections csrfToken={csrfToken} globals={data.targets} />
      <Panel title={t.title} description={t.intro}>
        <p className="px-5 py-4 text-body text-muted">{t.introMore}</p>
        {showRemoteS3Test && (
          <div className="flex flex-wrap items-end gap-3 border-t border-border-soft px-5 py-3">
            <div className="min-w-56 max-w-xs flex-1 space-y-1.5">
              <Label htmlFor="backup-target-test-host">{m.admin.backups.multiNode.testHostLabel}</Label>
              <NativeSelect
                id="backup-target-test-host"
                value={effectiveTestHostId}
                disabled={busy !== null}
                onChange={(e) => setTestHostId(e.target.value)}
              >
                <option value="">{m.admin.backups.multiNode.testHostLocal}</option>
                {remoteWorkerHosts.map((host) => {
                  const offline = host.tunnelConnected === false;
                  const label = offline ? format(m.admin.sites.placementOfflineLabel, { hostname: host.hostname }) : host.hostname;
                  return (
                    <option key={host.id} value={host.id}>
                      {label}
                    </option>
                  );
                })}
              </NativeSelect>
            </div>
          </div>
        )}
        {notice && (
          <div className="px-5 pb-4">
            <Alert variant={notice.ok ? "default" : "destructive"} role={notice.ok ? "status" : "alert"}>
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          </div>
        )}
        {data.targets.length === 0 ? (
          <div className="p-5">
            <EmptyState title={t.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.columns.name}</TableHead>
                <TableHead className="hidden sm:table-cell">{t.columns.kind}</TableHead>
                <TableHead>{t.columns.state}</TableHead>
                <TableHead className="hidden text-right md:table-cell">{t.columns.backups}</TableHead>
                <TableHead className="w-12 text-right">
                  <span className="sr-only">{t.columns.actions}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.targets.map((x) => {
                const archived = x.archivedAt !== null;
                const rowBusy = busy !== null;
                const state = targetState(m, x);
                const failed = x.lastTest?.outcome === "failed";
                const deletable = canDeleteTarget(x);
                return (
                  <TableRow key={x.id}>
                    <TableCell className="font-medium">
                      {x.name}
                      {x.legacy && <Tag className="ml-2">{t.legacy}</Tag>}
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <Tag>{t.kind[x.kind]}</Tag>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={state.tone}>{state.label}</StatusPill>
                      {!archived && <BackupSchedule targetId={x.id} csrfToken={csrfToken} />}
                      {!archived && (
                        <p className={`mt-1 text-caption ${failed ? "text-down" : "text-muted"}`} suppressHydrationWarning>
                          {targetTestText(m, x, locale)}
                        </p>
                      )}
                      <div className="mt-2 flex flex-col gap-1 text-body">
                        <SwitchField id={`enabled-${x.id}`} label={t.switches.enabled} hint={t.switches.enabledHint}
                          name={x.name} checked={x.enabled} disabled={archived || rowBusy}
                          onChange={(v) => void patch(x, { enabled: v })} />
                        <SwitchField id={`mandatory-${x.id}`} label={m.cloud.mandatory} hint={m.cloud.hint}
                          name={x.name} checked={!!x.mandatory} disabled={archived || rowBusy}
                          onChange={(v) => void patch(x, { mandatory: v })} />
                        <SwitchField id={`selectable-${x.id}`} label={t.switches.customerSelectable} hint={t.switches.customerSelectableHint}
                          name={x.name} checked={x.customerSelectable} disabled={archived || rowBusy}
                          onChange={(v) => void patch(x, { customerSelectable: v })} />
                      </div>
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums md:table-cell">
                      {format(t.copiesCount, { count: x.usage.copies })}
                      {x.usage.applications > 0 && (
                        <p className="text-caption text-muted">
                          {format(x.usage.applications === 1 ? t.applicationsCountOne : t.applicationsCount, { count: x.usage.applications })}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="w-12 text-right">
                      {(!archived || deletable) && (
                        <RowActions label={format(m.admin.backups.actionsFor, { name: x.name })}>
                          {!archived && x.kind === "s3" && showRemoteS3Test && (
                            <RowActionsItem
                              icon={CheckIcon}
                              disabled={rowBusy}
                              onSelect={() => {
                                if (effectiveTestHostId) {
                                  const selectedHost = remoteWorkerHosts.find((h) => h.id === effectiveTestHostId);
                                  const hostname = selectedHost?.hostname ?? effectiveTestHostId;
                                  void run(
                                    `test:${x.id}:${effectiveTestHostId}`,
                                    "POST",
                                    `${BASE}/${x.id}/test`,
                                    { hostId: effectiveTestHostId },
                                    null,
                                    {
                                      // Remote probes do not overwrite global lastTest; render the outcome inline.
                                      onSuccess: (payload) => remoteTestNotice(m, hostname, payload),
                                      skipReload: true,
                                    },
                                  );
                                  return;
                                }
                                void run(`test:${x.id}:local`, "POST", `${BASE}/${x.id}/test`, {}, null);
                              }}
                            >
                              {busy?.startsWith(`test:${x.id}:`) ? t.test.testing : t.test.button}
                            </RowActionsItem>
                          )}
                          {!archived && (
                            <RowActionsItem icon={ArchiveIcon} disabled={rowBusy} onSelect={() => setPending({ kind: "archive", target: x })}>
                              {t.archive.button}
                            </RowActionsItem>
                          )}
                          {!archived && deletable && <RowActionsSeparator />}
                          {deletable && (
                            <RowActionsItem icon={DeleteIcon} tone="destructive" disabled={rowBusy} onSelect={() => setPending({ kind: "delete", target: x })}>
                              {t.delete.button}
                            </RowActionsItem>
                          )}
                        </RowActions>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Panel>

      {localAvailable && (
        <Panel
          title={t.local.title}
          description={t.local.intro}
          actions={
            local ? (
              <>
                <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setPending({ kind: "initialise", target: local })}>
                  <InitialiseIcon aria-hidden />
                  {busy === `init:${local.id}` ? t.local.initialising : t.local.initialise}
                </Button>
                <Button type="button" variant="outline" disabled={busy !== null}
                  onClick={() => void run(`test:${local.id}`, "POST", `${BASE}/${local.id}/test`, {}, null)}>
                  <CheckIcon aria-hidden />
                  {busy === `test:${local.id}` ? t.test.testing : t.test.button}
                </Button>
              </>
            ) : undefined
          }
        >
          <p className="px-5 py-4 text-body text-muted">{t.local.introMore}</p>
          <div className="px-5">
            <Alert role="note">
              <AlertDescription>{m.admin.backups.localWarning}</AlertDescription>
            </Alert>
          </div>
          {local ? (
            <LocalDetails target={local} />
          ) : (
            <form
              className="max-w-2xl px-5 py-4"
              onSubmit={(e) => {
                e.preventDefault();
                void run("create", "POST", BASE, { kind: "local", name: name.trim() }, t.saved);
              }}
            >
              <FieldRow>
                <FieldRowField label={t.local.name} htmlFor="local-target-name">
                  <Input id="local-target-name" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
                </FieldRowField>
                <FieldRowActions>
                  <Button type="submit" disabled={busy !== null || !data.localRootConfigured || name.trim() === ""}>
                    {busy === "create" ? t.local.adding : t.local.add}
                  </Button>
                </FieldRowActions>
              </FieldRow>
            </form>
          )}
        </Panel>
      )}

      <Dialog open={pending !== null} onOpenChange={(open) => { if (!open && !busyRef.current) setPending(null); }}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          {dialog && (
            <>
              <DialogHeader>
                <DialogTitle>{dialog.title}</DialogTitle>
                <DialogDescription>{dialog.body}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setPending(null)}>{dialog.cancel}</Button>
                <Button type="button" variant={pending.kind === "delete" ? "destructive" : "default"} disabled={busy !== null} onClick={() => void confirm()}>
                  {dialog.confirm}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SwitchField(p: { id: string; label: string; hint: string; name: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void }) {
  const t = useMessages().admin.backups.targets;
  return (
    <label htmlFor={p.id} className="flex items-center gap-2" title={p.hint}>
      <input id={p.id} type="checkbox" role="switch" checked={p.checked} disabled={p.disabled}
        aria-label={`${p.label} — ${format(t.switches.label, { name: p.name })}`}
        onChange={(e) => p.onChange(e.target.checked)} />
      <span>{p.label}</span>
    </label>
  );
}

/** The local destination's facts: its folder (read only), its state and last test, and its free space. Initialise and Test are the panel's buttons. */
function LocalDetails({ target }: { target: AdminBackupTargetDto }) {
  const m = useMessages();
  const locale = useLocale();
  const t = m.admin.backups.targets;
  const test = target.lastTest;
  const available = test?.availableBytes ?? null;
  const total = test?.totalBytes ?? null;
  const state = targetState(m, target);
  const space = available !== null && total !== null ? { free: formatSize(available, locale), total: formatSize(total, locale) } : null;
  return (
    <>
      <Facts
        items={[
          {
            label: t.local.root,
            value: <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-body font-normal">{target.local?.root ?? "—"}</code>,
            context: t.local.rootHint,
          },
          {
            label: t.columns.state,
            value: <StatusPill tone={state.tone}>{state.label}</StatusPill>,
            context: (
              <>
                <span className="block" suppressHydrationWarning>
                  {target.local?.initializedAt
                    ? format(t.local.initialised, { when: formatDateTime(target.local.initializedAt, locale) })
                    : t.local.notInitialised}
                </span>
                <span className="block" suppressHydrationWarning>
                  {targetTestText(m, target, locale)}
                </span>
              </>
            ),
          },
          {
            label: t.local.space,
            value: space ? format(t.capacity, space) : "—",
            context: space ? undefined : t.capacityUnknown,
          },
        ]}
      />
      {isLowSpace(test) && space && (
        <div className="px-5 py-4">
          <Alert variant="destructive" role="alert">
            <AlertDescription>{format(t.lowSpace, space)}</AlertDescription>
          </Alert>
        </div>
      )}
    </>
  );
}
