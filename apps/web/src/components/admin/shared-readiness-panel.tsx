"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  SHARED_READINESS_GATE_KEYS,
  type SharedReadinessGateKey,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import { Loader2 } from "lucide-react";
import { AdminApiErrorAlert, makeClientAdminError } from "@/components/admin/admin-api-error-alert";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useLocale, useMessages } from "@/i18n/provider";
import { resolveAdminApiError, type ResolvedAdminApiError } from "@/lib/admin-api-error";
import { diskQuotaBackendLabel, sharedReadinessStatusView } from "@/lib/host-status";

const CheckIcon = ACTION_ICON.check;
const FROM_SM = "hidden sm:table-cell";

export interface SharedReadinessPanelProps {
  hostId: string;
  initialNodePoolId: string | null | undefined;
  initialReport: SharedReadinessReport | null | undefined;
  initialCheckedAt?: string | null | undefined;
}

function isSharedReadinessReport(value: unknown): value is SharedReadinessReport {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SharedReadinessReport>;
  return (
    typeof candidate.ready === "boolean" &&
    typeof candidate.diskQuotaBackend === "string" &&
    typeof candidate.gates === "object" &&
    candidate.gates !== null
  );
}

function readPayloadData(payload: unknown): unknown {
  return typeof payload === "object" && payload !== null && "data" in payload ? payload.data : undefined;
}

export function SharedReadinessPanel({
  hostId,
  initialNodePoolId,
  initialReport,
  initialCheckedAt,
}: SharedReadinessPanelProps) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const r = m.admin.host.sharedReadiness;

  const [report, setReport] = React.useState<SharedReadinessReport | null>(initialReport ?? null);
  const [checkedAt, setCheckedAt] = React.useState<string | null>(
    initialReport?.checkedAt ?? initialCheckedAt ?? null,
  );
  const [checking, setChecking] = React.useState(false);
  const [probeError, setProbeError] = React.useState<ResolvedAdminApiError | null>(null);

  const overall = sharedReadinessStatusView(r.statuses, report ? report.ready : null);
  const backendWords = { backends: r.backends, unknown: m.admin.hosts.unknown };

  async function handleCheckReadiness() {
    if (checking) return;
    setChecking(true);
    setProbeError(null);
    try {
      const res = await fetch(`/api/admin/hosts/${encodeURIComponent(hostId)}/shared-readiness`, {
        method: "GET",
      });
      const json: unknown = await res.json().catch(() => null);
      const raw = readPayloadData(json);

      if (!res.ok || !raw) {
        setProbeError(resolveAdminApiError(m, json));
        return;
      }

      const nextReport = isSharedReadinessReport(raw)
        ? raw
        : isSharedReadinessReport((raw as { sharedReadiness?: unknown }).sharedReadiness)
          ? (raw as { sharedReadiness: SharedReadinessReport }).sharedReadiness
          : isSharedReadinessReport((raw as { report?: unknown }).report)
            ? (raw as { report: SharedReadinessReport }).report
            : null;

      if (!nextReport) {
        setProbeError(makeClientAdminError(m.errors.generic));
        return;
      }

      setReport(nextReport);
      setCheckedAt(nextReport.checkedAt);
      router.refresh();
    } catch {
      setProbeError(makeClientAdminError(m.errors.generic));
    } finally {
      setChecking(false);
    }
  }

  return (
    <Panel
      title={r.title}
      description={r.hint}
      actions={
        <>
          <StatusPill tone={overall.tone}>{overall.label}</StatusPill>
          <Button type="button" variant="outline" disabled={checking} onClick={handleCheckReadiness}>
            {checking ? <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" /> : <CheckIcon aria-hidden />}
            {checking ? r.checking : r.checkButton}
          </Button>
        </>
      }
    >
      <Facts
        items={[
          {
            label: r.nodePool,
            value: initialNodePoolId ? (
              <span className="font-mono text-body font-medium break-all">{initialNodePoolId}</span>
            ) : (
              <span className="text-body font-medium text-muted">{r.notAssigned}</span>
            ),
          },
          {
            label: r.diskQuotaBackend,
            value: report ? (
              <div>
                <div>{diskQuotaBackendLabel(backendWords, report.diskQuotaBackend)}</div>
                <div className="font-mono text-caption text-muted">{report.diskQuotaBackend}</div>
              </div>
            ) : (
              <span className="text-body font-medium text-muted">{r.neverChecked}</span>
            ),
          },
          {
            label: r.overallReadiness,
            value: <StatusPill tone={overall.tone}>{overall.label}</StatusPill>,
          },
          {
            label: r.lastChecked,
            value: checkedAt ? (
              <LocalTime iso={checkedAt} locale={locale} className="font-mono text-caption text-muted" />
            ) : (
              <span className="text-body font-medium text-muted">{r.neverChecked}</span>
            ),
          },
        ]}
      />

      {probeError ? (
        <div className="border-t p-4">
          <AdminApiErrorAlert error={probeError} />
        </div>
      ) : null}

      {report ? (
        <div className="border-t">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="whitespace-nowrap">{r.colGate}</TableHead>
                <TableHead className="whitespace-nowrap">{r.colStatus}</TableHead>
                <TableHead className={FROM_SM}>{r.colDetail}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {SHARED_READINESS_GATE_KEYS.map((gateKey: SharedReadinessGateKey) => {
                const gate = report.gates[gateKey];
                const gateMeta = r.gates[gateKey];
                const remediationText = !gate.passed ? gate.remediation || gateMeta.remediationFallback : null;
                return (
                  <TableRow key={gateKey}>
                    <TableCell>
                      <div className="font-medium text-foreground">{gateMeta.label}</div>
                      <div className="text-caption text-muted">{gateMeta.hint}</div>
                      <div className="mt-1 sm:hidden">
                        <div className="text-caption text-foreground">{gate.detail}</div>
                        {remediationText ? (
                          <div className="mt-1 text-caption text-warn">
                            {r.remediationLabel}: {remediationText}
                          </div>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <StatusPill tone={gate.passed ? "ok" : "down"}>
                        {gate.passed ? r.gatePassed : r.gateFailed}
                      </StatusPill>
                    </TableCell>
                    <TableCell className={FROM_SM}>
                      <div className="text-body text-foreground">{gate.detail}</div>
                      {remediationText ? (
                        <div className="mt-1 text-caption text-warn">
                          {r.remediationLabel}: {remediationText}
                        </div>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : !probeError ? (
        <div className="border-t p-4">
          <EmptyState title={r.empty} body={r.emptyHint} />
        </div>
      ) : null}
    </Panel>
  );
}
