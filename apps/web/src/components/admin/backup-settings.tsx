"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  AdminBackupTargetDto,
  AdminSiteBackupStatusDto,
  BackupLastRestoreDto,
  BackupProblem,
  BackupSettingsDto,
  BackupSettingsInput,
  BackupTestResultDto,
  HostDto,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Facts, type Fact } from "@/components/ui/facts";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { StatusPill } from "@/components/ui/status-pill";
import { RestoreBackupDialog } from "@/components/customer/restore-backup-dialog";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Drawer } from "@/components/ui/drawer";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatAdminErrorText, resolveAdminApiError } from "@/lib/admin-api-error";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import {
  isSitePlacementError,
  schedulableWorkerHosts,
  shouldShowSitePlacement,
} from "@/components/admin/site-placement-select";
import {
  adminRestoreErrorText,
  backupApiErrorText,
  backupDestinationState,
  backupFieldText,
  backupProblemText,
  draftFromSettings,
  emptySettingsFrom,
  formatDateTime,
  formatLocalHour,
  formatNightlyDate,
  formatUtcHour,
  isBackupTargetChanged,
  isSiteBusy,
  panelBackupDestinationState,
  startBackupSitesPolling,
  validateBackupSettingsForm,
  VALID_FIELD_KEYS,
  type ApiErrorDetail,
  type BackupFieldErrors,
  type BackupFormDraft,
} from "@/components/admin/backup-settings-lib";
import { BackupKeyNotice } from "@/components/admin/backup-key-notice";
import { BackupNotAvailable } from "@/components/admin/backup-not-available";
import { BackupConnectionTest } from "@/components/admin/backup-connection-test";
import { BackupS3Form, ConfirmTargetChangeBody, RemoveBackupTargetBody } from "@/components/admin/backup-s3-form";
import { BackupSiteStatus } from "@/components/admin/backup-site-status";

// The page's helpers and dialog bodies live in their own files; the names stay importable from here.
export {
  BACKUP_SITES_POLL_INTERVAL_MS,
  adminRestoreErrorText,
  adminRestoreText,
  backupApiErrorText,
  backupDestinationState,
  backupFieldText,
  backupProblemText,
  formatDateTime,
  formatLocalHour,
  formatNightlyDate,
  formatUtcHour,
  isBackupTargetChanged,
  panelBackupDestinationState,
  startBackupSitesPolling,
  validateBackupSettingsForm,
} from "@/components/admin/backup-settings-lib";
export type {
  BackupDestinationState,
  BackupFieldErrors,
  BackupFieldKey,
  BackupFormDraft,
  BackupTargetDiff,
  PollLoadResult,
} from "@/components/admin/backup-settings-lib";
export { ConfirmTargetChangeBody, RemoveBackupTargetBody };

const BASE = "/api/admin/backups";

/** Admin backup settings form, connection test, removal dialog, and per-site status table. */
export function BackupSettings({
  csrfToken,
  initial,
  sites: initialSites,
  targets = null,
  hosts = [],
  catalog,
}: {
  csrfToken: string;
  initial: BackupSettingsDto;
  sites: AdminSiteBackupStatusDto[] | null;
  /** The destinations the page already read for the cards below; null when that read failed. */
  targets?: AdminBackupTargetDto[] | null;
  /** Optional multi-node host inventory for cross-host S3 disaster recovery restores. */
  hosts?: readonly HostDto[];
  /** Optional Catalog + Drawer integration used by /admin/backups to place S3 settings & test in a Drawer. */
  catalog?: {
    s3DrawerOpen: boolean;
    onS3DrawerOpenChange: (open: boolean) => void;
    renderHeader: (state: { data: BackupSettingsDto; sites: AdminSiteBackupStatusDto[] | null; destinations: ReturnType<typeof backupDestinationState> }) => React.ReactNode;
  };
}) {
  const router = useRouter();
  const m = useMessages();
  const t = m.admin.backups;
  const locale = useLocale();

  const [data, setData] = useState(initial);
  const [draft, setDraft] = useState<BackupFormDraft>(() => draftFromSettings(initial));
  const [sites, setSites] = useState<AdminSiteBackupStatusDto[] | null>(initialSites);
  const [fieldErrors, setFieldErrors] = useState<BackupFieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | "test" | null>(null);
  const [confirmingChange, setConfirmingChange] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [testResult, setTestResult] = useState<BackupTestResultDto | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [sitesError, setSitesError] = useState<string | null>(null);
  const [startingSiteId, setStartingSiteId] = useState<string | null>(null);
  const [restoreRow, setRestoreRow] = useState<AdminSiteBackupStatusDto | null>(null);
  const [restoreTargetHostId, setRestoreTargetHostId] = useState("");
  const sitesSeq = useRef(0);
  const keys = useRef<KeptKeys>({});

  const refreshSites = useCallback(async () => {
    const requestSeq = ++sitesSeq.current;
    try {
      const res = await fetch(`${BASE}/sites`, { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (requestSeq !== sitesSeq.current) return;
      if (res.ok && Array.isArray(json?.data)) {
        setSites(json.data as AdminSiteBackupStatusDto[]);
        setSitesError(null);
      } else {
        setSitesError(backupApiErrorText(m, res.status, json, "sites"));
      }
    } catch {
      if (requestSeq === sitesSeq.current) {
        setSitesError(t.sitesLoadFailed);
      }
    }
  }, [m, t.sitesLoadFailed]);

  const anyRunning =
    data.available && (sites?.some(isSiteBusy) ?? false);

  useEffect(() => {
    if (!anyRunning) return;
    return startBackupSitesPolling({
      load: async () => {
        const started = sitesSeq.current;
        const res = await fetch(`${BASE}/sites`, { cache: "no-store" });
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          if (res.status === 401) setSitesError(m.site.files.errors.UNAUTHENTICATED);
          return { kind: "error", stop: true };
        }
        const json = await res.json().catch(() => null);
        if (started !== sitesSeq.current) return { kind: "stale" };
        if (!res.ok || !Array.isArray(json?.data)) return { kind: "error", stop: false };
        return { kind: "ok", sites: json.data as AdminSiteBackupStatusDto[] };
      },
      onSites: (next) => {
        setSitesError(null);
        setSites(next);
      },
      onError: () => {
        setSitesError(t.sitesLoadFailed);
      },
    });
  }, [anyRunning, m.site.files.errors.UNAUTHENTICATED, t.sitesLoadFailed]);

  // With `keyName` the action keeps its Idempotency-Key after a 5xx or a lost reply, so a retry replays; an answer of 2xx or 4xx ends it.
  async function callApi(
    method: string,
    url: string,
    body?: unknown,
    keyName?: string,
  ) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const res = await fetch(url, {
      method,
      headers: {
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        "X-CSRF-Token": csrfToken,
        ...(keyName ? { "Idempotency-Key": keyFor(keys.current, keyName, payload ?? "") } : {}),
      },
      body: payload,
    });
    if (keyName) settleKey(keys.current, keyName, res.status);
    return { res, json: await res.json().catch(() => null) };
  }

  const updateDraft = (patch: Partial<BackupFormDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  async function submitSave(input: BackupSettingsInput) {
    sitesSeq.current++;
    setBusy("save");
    try {
      const { res, json } = await callApi("PATCH", BASE, input);
      if (res.ok && json?.data) {
        const next = json.data as BackupSettingsDto;
        setData(next);
        setDraft(draftFromSettings(next));
        setFieldErrors({});
        setTestResult(null);
        setTestError(null);
        setNotice(t.saved);
        void refreshSites();
        // The destination list above is the page's: read it again, so the banner follows the new S3 destination.
        router.refresh();
        return;
      }
      const code = typeof json?.error?.code === "string" ? json.error.code : "";
      const details: ApiErrorDetail[] = Array.isArray(json?.error?.details) ? json.error.details : [];
      const known =
        code === "VALIDATION_ERROR"
          ? details.filter((d) => d.message && backupFieldText(t, d.message))
          : [];
      if (known.length !== 0) {
        setFieldErrors(
          Object.fromEntries(
            known.map((d) => [
              d.field && VALID_FIELD_KEYS.has(d.field) ? d.field : "endpoint",
              d.message!,
            ]),
          ) as BackupFieldErrors,
        );
        setError(backupFieldText(t, known[0]!.message!));
      } else {
        setError(backupApiErrorText(m, res.status, json, "settings"));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
      setConfirmingChange(false);
    }
  }

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const { input, fieldErrors: nextErrors, hasUnknownError } = validateBackupSettingsForm(
      draft,
      data.secretAccessKeySet,
    );
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length !== 0 || hasUnknownError) {
      if (hasUnknownError) setError(m.errors.VALIDATION_ERROR);
      return;
    }
    if (isBackupTargetChanged(data, draft)) {
      setConfirmingChange(true);
      return;
    }
    await submitSave(input);
  }

  async function handleConfirmTargetChange() {
    const { input, fieldErrors: nextErrors, hasUnknownError } = validateBackupSettingsForm(
      draft,
      data.secretAccessKeySet,
    );
    if (Object.keys(nextErrors).length !== 0 || hasUnknownError) {
      setFieldErrors(nextErrors);
      setConfirmingChange(false);
      if (hasUnknownError) setError(m.errors.VALIDATION_ERROR);
      return;
    }
    await submitSave(input);
  }

  async function handleRemoveTarget() {
    sitesSeq.current++;
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      const { res, json } = await callApi("DELETE", BASE);
      if (res.ok) {
        const next = json?.data ? (json.data as BackupSettingsDto) : emptySettingsFrom(data);
        setData(next);
        setDraft(draftFromSettings(next));
        setFieldErrors({});
        setTestResult(null);
        setTestError(null);
        setNotice(t.removed);
        void refreshSites();
        router.refresh();
      } else {
        setError(backupApiErrorText(m, res.status, json, "settings"));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
      setRemoving(false);
    }
  }

  async function handleRunTest() {
    setBusy("test");
    setError(null);
    setNotice(null);
    setTestResult(null);
    setTestError(null);
    try {
      const { res, json } = await callApi("POST", `${BASE}/test`);
      if (res.ok && json?.data) {
        const result = json.data as BackupTestResultDto;
        setTestResult(result);
        setData((prev) => ({
          ...prev,
          lastTest: {
            outcome: result.outcome,
            problem: result.problem,
            at: new Date().toISOString(),
          },
        }));
      } else {
        setTestError(backupApiErrorText(m, res.status, json, "test"));
      }
    } catch {
      setTestError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleRunSiteBackup(siteId: string) {
    setStartingSiteId(siteId);
    setSitesError(null);
    try {
      const { res, json } = await callApi(
        "POST",
        `${BASE}/sites/${encodeURIComponent(siteId)}/run`,
        {},
        `run:${siteId}`,
      );
      if (res.ok) {
        const opId = typeof json?.data?.operationId === "string" ? json.data.operationId : null;
        setSites((prev) =>
          prev
            ? prev.map((row) =>
                row.siteId === siteId
                  ? { ...row, lastStatus: "running", problem: null, runningOperationId: opId }
                  : row,
              )
            : prev,
        );
        void refreshSites();
      } else {
        setSitesError(backupApiErrorText(m, res.status, json, "sites"));
      }
    } catch {
      setSitesError(m.errors.generic);
    } finally {
      setStartingSiteId(null);
    }
  }

  const hasS3BackupTarget = targets
    ? targets.some((tgt) => tgt.kind === "s3" && (!tgt.archivedAt || tgt.usage.copies > 0))
    : data.configured;
  const canCrossHostRestore = shouldShowSitePlacement(hosts) && hasS3BackupTarget;
  const restoreWorkerHosts = canCrossHostRestore ? schedulableWorkerHosts(hosts) : [];

  async function handleConfirmRestore(confirmName: string) {
    const row = restoreRow;
    if (!row?.lastSuccessAt) return null;
    const targetHostId = canCrossHostRestore && restoreTargetHostId ? restoreTargetHostId : undefined;
    const baseBody = { backupId: row.lastSuccessBackupId ?? undefined, confirmName };
    const body = targetHostId ? { ...baseBody, targetHostId } : baseBody;
    try {
      const { res, json } = await callApi(
        "POST",
        `${BASE}/sites/${encodeURIComponent(row.siteId)}/restore`,
        body,
        `restore:${row.siteId}`,
      );
      if (!res.ok) {
        const errCode = typeof json?.error?.code === "string" ? json.error.code : "";
        const errDetails = Array.isArray(json?.error?.details)
          ? (json.error.details as { field?: string; reason?: string; message?: string }[])
          : [];
        const isCrossHostOrPlacement =
          errCode === "NODE_TUNNEL_OFFLINE" ||
          errDetails.some((d) => d.field === "targetHostId" || d.reason === "cross_host_requires_s3") ||
          isSitePlacementError(errCode, errDetails);
        if (isCrossHostOrPlacement) {
          if (errCode === "NODE_TUNNEL_OFFLINE") delete keys.current[`restore:${row.siteId}`];
          if (errDetails.some((d) => d.reason === "host_not_found" || d.reason === "node_pool_not_found")) {
            router.refresh();
          }
          return formatAdminErrorText(resolveAdminApiError(m, json));
        }
        return adminRestoreErrorText(m, res.status, json);
      }
      const lastRestore: BackupLastRestoreDto = {
        backupId: row.lastSuccessBackupId ?? "",
        backupStartedAt: row.lastSuccessAt,
        status: "running",
        finishedAt: null,
        problem: null,
      };
      setRestoreRow(null);
      setRestoreTargetHostId("");
      setSites((prev) => prev?.map((r) => (r.siteId === row.siteId ? { ...r, lastRestore } : r)) ?? prev);
      void refreshSites();
      return null;
    } catch {
      return m.errors.generic;
    }
  }


  const destinations = backupDestinationState(targets, data.configured);
  const panelDestinations = panelBackupDestinationState(targets, data.configured);

  // Where the backups stand, as two facts: the sites' nightly backups and the panel's own copy. Each has a pill, and the
  // sentence that says what to do (or what happened) under it.
  const siteFact = (): Fact => {
    const pill = t.state.pill;
    const label = t.state.siteBackups;
    if (destinations === "none") {
      // With the list read, a panel destination means the nightly panel copy is still made: only the sites have none.
      return {
        label,
        value: <StatusPill tone="idle">{pill.notSetUp}</StatusPill>,
        context: targets && panelDestinations !== "none" ? t.state.sitesNoDestination : t.state.neverSetUp,
      };
    }
    if (destinations === "localOnly") return { label, value: <StatusPill tone="warn">{pill.localOnly}</StatusPill>, context: t.state.localOnly };
    if (data.lastTest?.outcome === "failed") {
      return {
        label,
        value: <StatusPill tone="down">{pill.testFailed}</StatusPill>,
        context: (
          <span suppressHydrationWarning>
            {format(t.state.lastTestFailed, { when: formatDateTime(data.lastTest.at, locale) })} {backupProblemText(t, data.lastTest.problem)}
          </span>
        ),
      };
    }
    return {
      label,
      value: <StatusPill tone="ok">{pill.working}</StatusPill>,
      context: (
        <span suppressHydrationWarning>
          {format(t.state.working, {
            utc: formatUtcHour(data.scheduleHourUtc),
            local: formatLocalHour(data.scheduleHourUtc, locale),
            date: formatNightlyDate(data.lastNightlyRunOn, locale, t.state.nightlyNever),
          })}
        </span>
      ),
    };
  };

  const panelFact = (): Fact | null => {
    // The panel copy goes to whichever usable destination the panel policy names, S3 or local, with or without site backups.
    if (panelDestinations === "none") return null;
    const pill = t.state.pill;
    const label = t.state.panelCopy;
    const line = data.lastPanelBackup;
    if (line?.status === "failed") {
      const panelProblem = t.panelProblem as Partial<Record<BackupProblem, string>>;
      return {
        label,
        value: <StatusPill tone="down">{pill.failed}</StatusPill>,
        context: (
          <span suppressHydrationWarning>
            {`${format(t.panel.failed, { date: formatDateTime(line.at, locale) })} ${panelProblem[line.problem ?? "other"] ?? backupProblemText(t, line.problem)}`}
          </span>
        ),
      };
    }
    return {
      label,
      value: <StatusPill tone={line ? "ok" : "idle"}>{line ? pill.made : pill.never}</StatusPill>,
      context: (
        <span suppressHydrationWarning>
          {line
            ? format(panelDestinations === "localOnly" ? t.panel.madeLocal : t.panel.made, { date: formatDateTime(line.at, locale) })
            : t.panel.never}
        </span>
      ),
    };
  };

  const targetChanged = isBackupTargetChanged(data, draft);

  return (
    <div className="space-y-6">
      {!data.available && <BackupNotAvailable t={t} />}

      {data.available && (
        <>
          <BackupKeyNotice />

          {catalog ? (
            catalog.renderHeader({ data, sites, destinations })
          ) : (
            <Panel title={t.state.title}>
              <Facts items={[siteFact(), panelFact()].filter((x): x is Fact => x !== null)} />
            </Panel>
          )}

          {error && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {notice && (
            <Alert role="status">
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          )}

          {catalog ? (
            <Drawer
              open={catalog.s3DrawerOpen}
              onOpenChange={catalog.onS3DrawerOpenChange}
              title={m.admin.catalog.backups.legacyRowTitle}
              description={m.admin.catalog.backups.legacyRowDesc}
            >
              <div className="space-y-6">
                <BackupS3Form
                  data={data}
                  draft={draft}
                  fieldErrors={fieldErrors}
                  busy={busy}
                  targetChanged={targetChanged}
                  onChange={updateDraft}
                  onSubmit={handleFormSubmit}
                  onRemove={() => setRemoving(true)}
                />

                <BackupConnectionTest
                  configured={data.configured}
                  busy={busy !== null}
                  testing={busy === "test"}
                  result={testResult}
                  error={testError}
                  onRun={handleRunTest}
                />
              </div>
            </Drawer>
          ) : (
            <>
              <BackupS3Form
                data={data}
                draft={draft}
                fieldErrors={fieldErrors}
                busy={busy}
                targetChanged={targetChanged}
                onChange={updateDraft}
                onSubmit={handleFormSubmit}
                onRemove={() => setRemoving(true)}
              />

              <BackupConnectionTest
                configured={data.configured}
                busy={busy !== null}
                testing={busy === "test"}
                result={testResult}
                error={testError}
                onRun={handleRunTest}
              />
            </>
          )}

          <BackupSiteStatus
            sites={sites}
            sitesError={sitesError}
            totalBytes={data.newestBackupsTotalBytes}
            destinations={destinations}
            busy={busy !== null}
            startingSiteId={startingSiteId}
            onRun={handleRunSiteBackup}
            onRestore={(row) => {
              setRestoreTargetHostId("");
              setRestoreRow(row);
            }}
          />

          <RestoreBackupDialog
            backup={restoreRow?.lastSuccessAt ? { id: restoreRow.siteId, startedAt: restoreRow.lastSuccessAt } : null}
            siteName={restoreRow?.siteName ?? ""}
            open={restoreRow !== null}
            onOpenChange={(open) => {
              if (!open) {
                setRestoreRow(null);
                setRestoreTargetHostId("");
              }
            }}
            onConfirm={handleConfirmRestore}
            texts={t.restore}
            extraFields={
              canCrossHostRestore
                ? (restoreBusy) => (
                    <div className="space-y-1.5">
                      <Label htmlFor="restore-target-host">{t.multiNode.restoreTargetHostLabel}</Label>
                      <NativeSelect
                        id="restore-target-host"
                        value={restoreTargetHostId}
                        disabled={restoreBusy}
                        onChange={(e) => setRestoreTargetHostId(e.target.value)}
                      >
                        <option value="">{t.multiNode.restoreTargetHostCurrent}</option>
                        {restoreWorkerHosts.map((host) => {
                          const offline = host.transportMode === "remote-outbound" && host.tunnelConnected === false;
                          const label = offline ? format(m.admin.sites.placementOfflineLabel, { hostname: host.hostname }) : host.hostname;
                          return (
                            <option key={host.id} value={host.id}>
                              {label}
                            </option>
                          );
                        })}
                      </NativeSelect>
                      <p className="text-caption text-muted">
                        {restoreTargetHostId ? t.multiNode.restoreTargetHostS3Hint : t.multiNode.restoreTargetHostHint}
                      </p>
                    </div>
                  )
                : undefined
            }
            onCloseAutoFocus={returnFocusToRowActions}
          />

          <Dialog
            open={confirmingChange}
            onOpenChange={(open) => !open && busy === null && setConfirmingChange(false)}
          >
            <DialogContent>
              <ConfirmTargetChangeBody
                busy={busy === "save"}
                onConfirm={handleConfirmTargetChange}
                onCancel={() => setConfirmingChange(false)}
              />
            </DialogContent>
          </Dialog>

          <Dialog
            open={removing}
            onOpenChange={(open) => !open && busy === null && setRemoving(false)}
          >
            <DialogContent>
              <RemoveBackupTargetBody
                busy={busy === "remove"}
                onConfirm={handleRemoveTarget}
                onCancel={() => setRemoving(false)}
              />
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}
