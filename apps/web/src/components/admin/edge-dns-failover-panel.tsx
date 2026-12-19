"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  DNS_FAILOVER_MODES,
  EdgeDnsFailoverStatusDtoSchema,
  STRICT_RFC_HOSTNAME_REGEX,
  UpsertDnsFailoverRecordRequestSchema,
  redactSensitiveString,
  type ClusterDto,
  type DnsFailoverHealthStatus,
  type DnsFailoverMode,
  type DnsFailoverRecordDto,
  type EdgeDnsAutoSyncOutcome,
  type EdgeDnsFailoverStatusDto,
  type EdgeDnsVerifyResultDto,
} from "@hosting-panel/contracts";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import { AdminApiErrorAlert, makeClientAdminError } from "@/components/admin/admin-api-error-alert";
import { LoadError } from "@/components/shared/load-error";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Drawer } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import {
  RowActions,
  RowActionsItem,
  RowActionsSeparator,
  forgetRowActionsOpener,
  returnFocusToRowActions,
} from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { ChipToggle } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import {
  hasFieldError,
  resolveAdminApiError,
  type ResolvedAdminApiError,
} from "@/lib/admin-api-error";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const BASE = "/api/admin/edge/dns-failover";
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

const AddIcon = ACTION_ICON.add;
const SyncIcon = ACTION_ICON.refresh;
const VerifyIcon = ACTION_ICON.check;
const DeleteIcon = ACTION_ICON.delete;

const HEALTH_TONE: Readonly<Record<DnsFailoverHealthStatus, Tone>> = {
  healthy: "ok",
  degraded: "warn",
  down: "down",
  unknown: "warn",
};

const AUTO_SYNC_OUTCOME_TONE: Readonly<Record<EdgeDnsAutoSyncOutcome, Tone>> = {
  synced: "ok",
  "skipped-all-down": "warn",
  error: "down",
};

function getAdapterPill(status: EdgeDnsFailoverStatusDto, m: Messages): { tone: Tone; label: string } {
  const d = m.admin.certificates.dnsFailover;
  if (status.adapterMode === "live" && status.liveSyncReady) {
    const providerLabel = status.provider ? m.admin.certificates.providers[status.provider] : "";
    return { tone: "ok", label: format(d.adapterConnected, { provider: providerLabel }) };
  }
  if (status.adapterMode === "custom") {
    return { tone: "ok", label: d.adapterCustom };
  }
  if (status.adapterMode === "unsupported-provider") {
    const providerLabel = status.provider ? m.admin.certificates.providers[status.provider] : "";
    return {
      tone: "warn",
      label: providerLabel
        ? format(d.adapterUnsupportedWithProvider, { provider: providerLabel })
        : d.adapterUnsupported,
    };
  }
  return { tone: "warn", label: d.adapterUnconfigured };
}

function getVerifyAlertVariant(result: EdgeDnsVerifyResultDto): "ok" | "warn" | "down" {
  if (result.status === "error") return "down";
  if (result.verified && result.inSync) return "ok";
  return "warn";
}

function getVerifySummary(result: EdgeDnsVerifyResultDto, m: Messages): string {
  const d = m.admin.certificates.dnsFailover;
  if (result.status === "error") return d.verifyStatusError;
  if (result.status === "unconfigured") return d.verifyStatusUnconfigured;
  if (result.status === "unsupported-provider") {
    const providerLabel = result.provider ? m.admin.certificates.providers[result.provider] : "";
    return providerLabel
      ? format(d.verifyStatusUnsupportedWithProvider, { provider: providerLabel })
      : d.verifyStatusUnsupported;
  }
  return result.inSync ? d.verifyStatusInSync : d.verifyStatusDrift;
}

const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function resolveFailoverError(m: Messages, payload: unknown): ResolvedAdminApiError {
  const resolved = resolveAdminApiError(m, payload, {
    domain_conflict: m.admin.certificates.dnsFailover.domainConflict,
    DOMAIN_CONFLICT: m.admin.certificates.dnsFailover.domainConflict,
  });
  if (resolved.code === "DOMAIN_CONFLICT" && !resolved.detail && resolved.message === m.errors.generic) {
    return { ...resolved, message: m.admin.certificates.dnsFailover.domainConflict };
  }
  return resolved;
}

function zodIssuesToClientError(
  m: Messages,
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
): ResolvedAdminApiError {
  const fieldErrors: Record<string, string> = {};
  let firstMessage: string | null = null;
  for (const issue of issues) {
    const cleaned = redactSensitiveString(issue.message).replace(/\s+/g, " ").trim();
    const message = cleaned.length > 0 ? cleaned : m.errors.VALIDATION_ERROR;
    if (!firstMessage) firstMessage = message;
    const joinedPath = issue.path.map(String).join(".");
    if (joinedPath && !FORBIDDEN_FIELD_KEYS.has(joinedPath) && !Object.hasOwn(fieldErrors, joinedPath)) {
      fieldErrors[joinedPath] = message;
    }
    const rootField = issue.path[0] !== undefined ? String(issue.path[0]) : "";
    if (
      rootField &&
      rootField !== joinedPath &&
      !FORBIDDEN_FIELD_KEYS.has(rootField) &&
      !Object.hasOwn(fieldErrors, rootField)
    ) {
      fieldErrors[rootField] = message;
    }
  }
  return makeClientAdminError(firstMessage ?? m.errors.VALIDATION_ERROR, fieldErrors);
}

export interface EdgeDnsFailoverOrganizationOption {
  id: string;
  name: string;
}

export interface EdgeDnsFailoverNodeOption {
  hostId: string;
  hostname: string;
}

export interface EdgeDnsFailoverPanelProps {
  csrfToken: string;
  initialRecords: DnsFailoverRecordDto[];
  initialStatus?: EdgeDnsFailoverStatusDto | null;
  initialClusters?: ClusterDto[];
  organizations?: EdgeDnsFailoverOrganizationOption[];
  edgeNodes?: EdgeDnsFailoverNodeOption[];
  readFailed?: boolean;
  readOnly?: boolean;
}

/**
 * Two-Tier Edge DNS failover records and configuration drawer
 * mounted on /admin/certificates.
 */
export function EdgeDnsFailoverPanel({
  csrfToken,
  initialRecords,
  initialStatus = null,
  initialClusters = [],
  organizations = [],
  edgeNodes = [],
  readFailed = false,
  readOnly = false,
}: EdgeDnsFailoverPanelProps) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const d = m.admin.certificates.dnsFailover;

  const [records, setRecords] = React.useState<DnsFailoverRecordDto[]>(initialRecords);
  React.useEffect(() => {
    setRecords(initialRecords);
  }, [initialRecords]);

  const [status, setStatus] = React.useState<EdgeDnsFailoverStatusDto | null>(initialStatus);
  React.useEffect(() => {
    setStatus(initialStatus);
  }, [initialStatus]);

  const defaultClusterId = initialClusters[0]?.id ?? initialRecords[0]?.clusterId ?? "cluster_default";
  const defaultOrganizationId = organizations[0]?.id ?? initialRecords[0]?.organizationId ?? "";

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [clusterId, setClusterId] = React.useState(defaultClusterId);
  const [organizationId, setOrganizationId] = React.useState(defaultOrganizationId);
  const [hostname, setHostname] = React.useState("");
  const [mode, setMode] = React.useState<DnsFailoverMode>("managed-multi-a");
  const [ttlSeconds, setTtlSeconds] = React.useState("60");
  const [selectedEdgeIds, setSelectedEdgeIds] = React.useState<string[]>([]);

  const [busy, setBusy] = React.useState<"save" | "sync" | "verify" | "remove" | null>(null);
  const [formError, setFormError] = React.useState<ResolvedAdminApiError | null>(null);
  const [listNotice, setListNotice] = React.useState<
    { tone: "ok"; text: string } | { tone: "down"; error: ResolvedAdminApiError } | null
  >(null);
  const [verifyResult, setVerifyResult] = React.useState<EdgeDnsVerifyResultDto | null>(null);
  const [removingRecord, setRemovingRecord] = React.useState<DnsFailoverRecordDto | null>(null);
  const [removeError, setRemoveError] = React.useState<ResolvedAdminApiError | null>(null);

  const keys = React.useRef<KeptKeys>({});
  // Mirrors busy synchronously so rapid double-clicks before re-render cannot fire duplicate requests.
  const busyRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const verifySeqRef = React.useRef(0);
  const statusSeqRef = React.useRef(0);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasRowActions = !readOnly && records.length > 0;
  const adapterPill = status ? getAdapterPill(status, m) : null;
  const recentEvents = status ? status.recentEvents.slice(0, 3) : [];

  function openDrawer() {
    setFormError(null);
    setClusterId((prev) => prev || defaultClusterId);
    setOrganizationId((prev) => prev || defaultOrganizationId);
    setHostname("");
    setMode("managed-multi-a");
    setTtlSeconds("60");
    setSelectedEdgeIds([]);
    setDrawerOpen(true);
  }

  function closeDrawer() {
    setDrawerOpen(false);
    setFormError(null);
  }

  function toggleEdgeNode(hostId: string) {
    setFormError(null);
    setSelectedEdgeIds((prev) =>
      prev.includes(hostId) ? prev.filter((id) => id !== hostId) : [...prev, hostId],
    );
  }

  async function handleSave(ev: React.FormEvent) {
    ev.preventDefault();
    if (busyRef.current) return;
    setFormError(null);
    setListNotice(null);

    const cleanCluster = clusterId.trim();
    if (!cleanCluster) {
      setFormError(makeClientAdminError(d.clusterRequired, "clusterId"));
      return;
    }

    const cleanOrg = organizationId.trim();
    if (!cleanOrg) {
      setFormError(makeClientAdminError(d.orgRequired, "organizationId"));
      return;
    }

    const cleanHostname = hostname.trim().toLowerCase();
    if (!cleanHostname || !STRICT_RFC_HOSTNAME_REGEX.test(cleanHostname)) {
      setFormError(makeClientAdminError(d.hostnameInvalid, "hostname"));
      return;
    }

    const parsedTtl = Number(ttlSeconds);
    if (!Number.isInteger(parsedTtl) || parsedTtl < 10 || parsedTtl > 3600) {
      setFormError(makeClientAdminError(d.ttlInvalid, "ttlSeconds"));
      return;
    }

    const candidate = {
      clusterId: cleanCluster,
      organizationId: cleanOrg,
      hostname: cleanHostname,
      mode,
      ttlSeconds: parsedTtl,
      ...(selectedEdgeIds.length > 0 ? { targetEdgeHostIds: selectedEdgeIds } : {}),
    };

    const parsed = UpsertDnsFailoverRecordRequestSchema.safeParse(candidate);
    if (!parsed.success) {
      setFormError(zodIssuesToClientError(m, parsed.error.issues));
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    busyRef.current = true;
    setBusy("save");
    try {
      const res = await fetch(BASE, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, "edge:dns-failover:upsert", sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, "edge:dns-failover:upsert", res.status);

      const json = (await res.json().catch(() => null)) as { data?: DnsFailoverRecordDto } | null;
      if (!mountedRef.current) return;
      if (!res.ok || !(json && "data" in json && json.data)) {
        setFormError(resolveFailoverError(m, json));
        return;
      }

      const saved = json.data;
      setRecords((prev) => {
        const next = prev.filter(
          (item) =>
            item.id !== saved.id &&
            !(item.clusterId === saved.clusterId && item.hostname === saved.hostname),
        );
        return [...next, saved].sort((a, b) => a.hostname.localeCompare(b.hostname));
      });
      setVerifyResult((prev) => (prev?.recordId === saved.id ? null : prev));
      setDrawerOpen(false);
      if (saved.lastError) {
        setListNotice({ tone: "down", error: makeClientAdminError(saved.lastError) });
      } else {
        setListNotice({ tone: "ok", text: format(d.savedNotice, { hostname: saved.hostname }) });
      }
      void refreshStatus();
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setFormError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function refreshStatus() {
    const seq = ++statusSeqRef.current;
    try {
      const statusRes = await fetch(`${BASE}/status`, { method: "GET", cache: "no-store" });
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      if (!statusRes.ok) return;
      const statusJson = (await statusRes.json().catch(() => null)) as { data?: unknown } | null;
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      const parsed =
        statusJson && typeof statusJson === "object" && "data" in statusJson
          ? EdgeDnsFailoverStatusDtoSchema.safeParse(statusJson.data)
          : null;
      if (parsed?.success) {
        setStatus(parsed.data);
      }
    } catch {
      // Best-effort refresh: the mutation already succeeded.
    }
  }

  async function handleSyncRecord(record: DnsFailoverRecordDto) {
    if (busyRef.current) return;
    setListNotice(null);
    busyRef.current = true;
    setBusy("sync");
    const slot = `edge:dns-failover:sync:${record.id}`;
    const body = "{}";

    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(record.id)}/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, slot, body),
        },
        body,
      });
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: DnsFailoverRecordDto } | null;
      if (!mountedRef.current) return;
      if (!res.ok || !(json && "data" in json && json.data)) {
        setListNotice({ tone: "down", error: resolveFailoverError(m, json) });
        return;
      }

      const updated = json.data;
      setRecords((prev) => prev.map((item) => (item.id === record.id ? updated : item)));
      setVerifyResult((prev) => (prev && prev.recordId === record.id ? null : prev));
      if (updated.lastError) {
        setListNotice({ tone: "down", error: makeClientAdminError(updated.lastError) });
      } else {
        setListNotice({ tone: "ok", text: format(d.syncedNotice, { hostname: record.hostname }) });
      }
      await refreshStatus();
      if (!mountedRef.current) return;
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setListNotice({ tone: "down", error: makeClientAdminError(m.errors.generic) });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleVerifyRecord(record: DnsFailoverRecordDto) {
    if (busyRef.current) return;
    const seq = ++verifySeqRef.current;
    setListNotice(null);
    busyRef.current = true;
    setBusy("verify");
    const slot = `edge:dns-failover:verify:${record.id}`;
    const body = "{}";

    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(record.id)}/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, slot, body),
        },
        body,
      });
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: EdgeDnsVerifyResultDto } | null;
      if (!mountedRef.current || seq !== verifySeqRef.current) return;
      if (!res.ok || !(json && "data" in json && json.data)) {
        setVerifyResult(null);
        setListNotice({ tone: "down", error: resolveFailoverError(m, json) });
        return;
      }

      setVerifyResult(json.data);
    } catch {
      if (!mountedRef.current || seq !== verifySeqRef.current) return;
      setVerifyResult(null);
      setListNotice({ tone: "down", error: makeClientAdminError(m.errors.generic) });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleConfirmRemove() {
    if (busyRef.current || !removingRecord) return;
    setRemoveError(null);
    setListNotice(null);
    busyRef.current = true;
    setBusy("remove");
    const slot = `edge:dns-failover:remove:${removingRecord.id}`;

    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(removingRecord.id)}`, {
        method: "DELETE",
        headers: {
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, slot, ""),
        },
      });
      settleKey(keys.current, slot, res.status);

      const json: unknown = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setRemoveError(resolveFailoverError(m, json));
        return;
      }

      const removedHostname = removingRecord.hostname;
      const removedId = removingRecord.id;
      forgetRowActionsOpener();
      setRecords((prev) => prev.filter((item) => item.id !== removedId));
      setVerifyResult((prev) => (prev && prev.recordId === removedId ? null : prev));
      setRemovingRecord(null);
      setListNotice({ tone: "ok", text: format(d.removedNotice, { hostname: removedHostname }) });
      void refreshStatus();
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setRemoveError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  return (
    <>
      <Panel
        title={d.title}
        description={d.hint}
        actions={
          readOnly ? undefined : (
            <Button type="button" disabled={readFailed || busy !== null} onClick={openDrawer}>
              <AddIcon aria-hidden className="size-4" />
              {d.configureButton}
            </Button>
          )
        }
      >
        {status && adapterPill ? (
          <div className="border-b px-5 py-3 space-y-3" data-testid="dns-failover-status-bar">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-caption font-medium text-muted">{d.adapterStatusLabel}</span>
                <StatusPill tone={adapterPill.tone}>{adapterPill.label}</StatusPill>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
                <span>
                  {status.autoSyncEnabled && status.intervalMs !== null
                    ? format(d.autoSyncActive, { seconds: Math.max(1, Math.round(status.intervalMs / 1000)) })
                    : d.autoSyncPaused}
                </span>
                <span>
                  {status.lastAutoSyncAt ? (
                    <LocalTime
                      iso={status.lastAutoSyncAt}
                      locale={locale}
                      sentence={d.lastAutoSyncAt}
                      className="tabular-nums"
                    />
                  ) : (
                    d.lastAutoSyncNever
                  )}
                </span>
              </div>
            </div>

            {status.lastAutoSyncError ? (
              <p className="text-caption text-down">
                {format(d.lastAutoSyncErrorLabel, { error: status.lastAutoSyncError })}
              </p>
            ) : null}

            {recentEvents.length > 0 ? (
              <div className="space-y-1.5 border-t border-border pt-2.5">
                <p className="text-caption font-medium text-muted">{d.recentEventsTitle}</p>
                <ul className="space-y-1.5">
                  {recentEvents.map((event, index) => (
                    <li
                      key={`${event.recordId}-${event.timestamp}-${index}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption"
                    >
                      <span className="font-mono font-medium text-foreground">{event.hostname}</span>
                      <StatusPill tone={AUTO_SYNC_OUTCOME_TONE[event.outcome]}>
                        {d.autoSyncOutcomes[event.outcome]}
                      </StatusPill>
                      <LocalTime
                        iso={event.timestamp}
                        locale={locale}
                        className="text-muted tabular-nums"
                      />
                      {event.activeIps.length > 0 ? (
                        <span className="font-mono text-muted">
                          {format(d.eventIps, { ips: event.activeIps.join(", ") })}
                        </span>
                      ) : null}
                      {event.error ? (
                        <span className="text-down">
                          {event.error}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {listNotice ? (
          <div className="border-b px-5 py-3">
            {listNotice.tone === "down" ? (
              <AdminApiErrorAlert error={listNotice.error} />
            ) : (
              <Alert variant="ok" role="status">
                <AlertDescription>{listNotice.text}</AlertDescription>
              </Alert>
            )}
          </div>
        ) : null}

        {verifyResult ? (
          <div className="border-b px-5 py-3" data-testid="dns-failover-verify-result">
            <Alert
              variant={getVerifyAlertVariant(verifyResult)}
              role={verifyResult.status === "error" ? "alert" : "status"}
            >
              <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {d.verifyResultTitle}{" "}
                  <span className="font-mono">{verifyResult.hostname}</span>
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setVerifyResult(null)}
                >
                  {d.verifyDismiss}
                </Button>
              </AlertTitle>
              <AlertDescription className="space-y-1.5">
                <p>{getVerifySummary(verifyResult, m)}</p>
                {verifyResult.zoneName ? (
                  <p className="text-caption">
                    {d.verifyZoneLabel}{" "}
                    <span className="font-mono">{verifyResult.zoneName}</span>
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption">
                  <span>
                    {d.verifyPlannedIpsLabel}{" "}
                    <span className="font-mono">
                      {verifyResult.plannedActiveIps.length > 0
                        ? verifyResult.plannedActiveIps.join(", ")
                        : d.noActiveIps}
                    </span>
                  </span>
                  <span>
                    {d.verifyRemoteIpsLabel}{" "}
                    <span className="font-mono">
                      {verifyResult.remoteIps.length > 0
                        ? verifyResult.remoteIps.join(", ")
                        : d.noActiveIps}
                    </span>
                  </span>
                </div>
                <p className="text-caption tabular-nums">
                  {format(d.verifyDiffSummary, {
                    create: verifyResult.diff.toCreate.length,
                    update: verifyResult.diff.toUpdate.length,
                    remove: verifyResult.diff.toDelete.length,
                    unchanged: verifyResult.diff.unchanged.length,
                  })}
                </p>
                {verifyResult.error ? <p className="text-caption">{verifyResult.error}</p> : null}
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        {readFailed ? (
          <div className="p-4">
            <LoadError m={m} />
          </div>
        ) : records.length === 0 ? (
          <div className="p-4">
            <EmptyState title={d.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="whitespace-nowrap">{d.colHostname}</TableHead>
                <TableHead className={`${FROM_SM} whitespace-nowrap`}>{d.colMode}</TableHead>
                <TableHead className={`${FROM_MD} whitespace-nowrap`}>{d.colActiveIps}</TableHead>
                <TableHead className="whitespace-nowrap">{d.colSlaHealth}</TableHead>
                {hasRowActions ? (
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{d.colActions}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.map((record) => (
                <TableRow key={record.id}>
                  <TableCell>
                    <div className="font-mono font-medium text-foreground whitespace-nowrap">{record.hostname}</div>
                    {record.lastError ? (
                      <p className="mt-1 text-caption text-down">
                        {record.lastError}
                      </p>
                    ) : null}
                  </TableCell>
                  <TableCell className={`${FROM_SM} whitespace-nowrap`}>
                    <Tag>{d.modes[record.mode]}</Tag>
                    <div className="mt-1 font-mono text-caption text-muted tabular-nums whitespace-nowrap">
                      {format(d.ttlValue, { seconds: record.ttlSeconds })}
                    </div>
                  </TableCell>
                  <TableCell className={FROM_MD}>
                    {record.activeIps.length > 0 ? (
                      <span className="font-mono text-caption text-foreground">
                        {record.activeIps.join(", ")}
                      </span>
                    ) : (
                      <span className="text-muted whitespace-nowrap">{d.noActiveIps}</span>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    <StatusPill tone={HEALTH_TONE[record.healthStatus]}>
                      {d.healthStatuses[record.healthStatus]}
                    </StatusPill>
                    <div className="mt-1 text-caption text-muted whitespace-nowrap">{d.slaLevels[record.slaLevel]}</div>
                  </TableCell>
                  {hasRowActions ? (
                    <TableCell className="w-12 text-right">
                      <RowActions label={format(d.actionsFor, { hostname: record.hostname })}>
                        <RowActionsItem
                          icon={SyncIcon}
                          disabled={busy !== null}
                          onSelect={() => handleSyncRecord(record)}
                        >
                          {d.syncNow}
                        </RowActionsItem>
                        <RowActionsItem
                          icon={VerifyIcon}
                          disabled={busy !== null}
                          onSelect={() => handleVerifyRecord(record)}
                        >
                          {d.verifyDryRun}
                        </RowActionsItem>
                        <RowActionsSeparator />
                        <RowActionsItem
                          icon={DeleteIcon}
                          tone="destructive"
                          disabled={busy !== null}
                          onSelect={() => {
                            setRemoveError(null);
                            setRemovingRecord(record);
                          }}
                        >
                          {d.remove}
                        </RowActionsItem>
                      </RowActions>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Drawer
        open={drawerOpen}
        onOpenChange={(next) => {
          if (!next) closeDrawer();
          else setDrawerOpen(true);
        }}
        title={d.drawerTitle}
        description={d.drawerDesc}
        className="max-w-xl"
      >
        <form id="edge-dns-failover-form" onSubmit={handleSave} className="space-y-5" noValidate>
          {initialClusters.length > 1 ? (
            <div className="space-y-1.5">
              <Label htmlFor="dns-failover-cluster">{d.clusterLabel}</Label>
              <NativeSelect
                id="dns-failover-cluster"
                value={clusterId}
                onChange={(ev) => {
                  setClusterId(ev.target.value);
                  setFormError(null);
                }}
                aria-invalid={hasFieldError(formError, "clusterId") || undefined}
                disabled={busy !== null}
              >
                {initialClusters.map((cluster) => (
                  <option key={cluster.id} value={cluster.id}>
                    {`${cluster.name} (${cluster.wireguardCidr})`}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : initialClusters.length === 0 ? (
            <div className="space-y-1.5">
              <Label htmlFor="dns-failover-cluster">{d.clusterLabel}</Label>
              <Input
                id="dns-failover-cluster"
                value={clusterId}
                onChange={(ev) => {
                  setClusterId(ev.target.value);
                  setFormError(null);
                }}
                aria-invalid={hasFieldError(formError, "clusterId") || undefined}
                placeholder={d.clusterPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy !== null}
              />
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="dns-failover-organization">{d.organizationLabel}</Label>
            {organizations.length > 0 ? (
              <NativeSelect
                id="dns-failover-organization"
                value={organizationId}
                onChange={(ev) => {
                  setOrganizationId(ev.target.value);
                  setFormError(null);
                }}
                aria-invalid={hasFieldError(formError, "organizationId") || undefined}
                disabled={busy !== null}
              >
                {organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id="dns-failover-organization"
                value={organizationId}
                onChange={(ev) => {
                  setOrganizationId(ev.target.value);
                  setFormError(null);
                }}
                aria-invalid={hasFieldError(formError, "organizationId") || undefined}
                placeholder={d.organizationPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy !== null}
              />
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="dns-failover-hostname">{d.hostnameLabel}</Label>
            <Input
              id="dns-failover-hostname"
              value={hostname}
              onChange={(ev) => {
                setHostname(ev.target.value);
                setFormError(null);
              }}
              aria-invalid={hasFieldError(formError, "hostname", "domain") || undefined}
              placeholder={d.hostnamePlaceholder}
              className="font-mono"
              maxLength={253}
              disabled={busy !== null}
            />
          </div>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="dns-failover-mode">{d.modeLabel}</Label>
              <NativeSelect
                id="dns-failover-mode"
                value={mode}
                onChange={(ev) => {
                  setMode(ev.target.value as DnsFailoverMode);
                  setFormError(null);
                }}
                aria-invalid={hasFieldError(formError, "mode") || undefined}
                disabled={busy !== null}
              >
                {DNS_FAILOVER_MODES.map((option) => (
                  <option key={option} value={option}>
                    {d.modeOptions[option]}
                  </option>
                ))}
              </NativeSelect>
            </div>

            {mode === "static-single-a" ? (
              <Alert id="dns-failover-mode-notice" variant="warn" role="status">
                <AlertTriangle aria-hidden className="size-4" />
                <AlertTitle>{d.staticWarnTitle}</AlertTitle>
                <AlertDescription>{d.staticWarnBody}</AlertDescription>
              </Alert>
            ) : (
              <Alert id="dns-failover-mode-notice" variant="ok" role="status">
                <ShieldCheck aria-hidden className="size-4" />
                <AlertTitle>{d.multiANoticeTitle}</AlertTitle>
                <AlertDescription>{d.multiANoticeBody}</AlertDescription>
              </Alert>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="dns-failover-ttl">{d.ttlLabel}</Label>
            <Input
              id="dns-failover-ttl"
              type="number"
              min={10}
              max={3600}
              value={ttlSeconds}
              onChange={(ev) => {
                setTtlSeconds(ev.target.value);
                setFormError(null);
              }}
              aria-invalid={hasFieldError(formError, "ttlSeconds") || undefined}
              aria-describedby="dns-failover-ttl-hint"
              className="font-mono tabular-nums"
              disabled={busy !== null}
            />
            <p id="dns-failover-ttl-hint" className="text-caption text-muted">
              {d.ttlHint}
            </p>
          </div>

          {edgeNodes.length > 0 ? (
            <div className="space-y-2">
              <Label id="dns-failover-target-edges-label">{d.targetEdgesLabel}</Label>
              <div
                id="dns-failover-target-edges"
                role="group"
                aria-labelledby="dns-failover-target-edges-label"
                aria-invalid={hasFieldError(formError, "targetEdgeHostIds") || undefined}
                className={
                  hasFieldError(formError, "targetEdgeHostIds")
                    ? "flex flex-wrap gap-2 rounded-md border border-down p-2"
                    : "flex flex-wrap gap-2"
                }
              >
                {edgeNodes.map((node) => (
                  <ChipToggle
                    key={node.hostId}
                    selected={selectedEdgeIds.includes(node.hostId)}
                    onToggle={() => toggleEdgeNode(node.hostId)}
                    disabled={busy !== null}
                  >
                    <span className="font-mono text-caption">{node.hostname}</span>
                  </ChipToggle>
                ))}
              </div>
              <p className="text-caption text-muted">{d.targetEdgesHint}</p>
            </div>
          ) : null}

          <AdminApiErrorAlert error={formError} />

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="outline" disabled={busy !== null} onClick={closeDrawer}>
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy !== null}>
              {busy === "save" ? d.saving : d.saveSubmit}
            </Button>
          </div>
        </form>
      </Drawer>

      <Dialog
        open={removingRecord !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "remove") {
            setRemovingRecord(null);
            setRemoveError(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{d.removeTitle}</DialogTitle>
            <DialogDescription>
              {removingRecord ? format(d.removeConfirm, { hostname: removingRecord.hostname }) : ""}
            </DialogDescription>
          </DialogHeader>

          <AdminApiErrorAlert error={removeError} />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy === "remove"}
              onClick={() => {
                setRemovingRecord(null);
                setRemoveError(null);
              }}
            >
              {m.common.cancel}
            </Button>
            <Button type="button" variant="destructive" disabled={busy === "remove"} onClick={handleConfirmRemove}>
              {busy === "remove" ? d.removing : d.remove}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
