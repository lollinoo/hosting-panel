"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  EdgeTlsFleetStatusDtoSchema,
  type EdgeTlsFleetStatusDto,
} from "@hosting-panel/contracts";
import { Loader2 } from "lucide-react";
import { AdminApiErrorAlert, makeClientAdminError } from "@/components/admin/admin-api-error-alert";
import { LoadError } from "@/components/shared/load-error";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { resolveAdminApiError, type ResolvedAdminApiError } from "@/lib/admin-api-error";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const SYNC_PATH = "/api/admin/edge/tls-sync";
const STATUS_PATH = "/api/admin/edge/tls-status";
const FROM_SM = "hidden sm:table-cell";

const RefreshIcon = ACTION_ICON.refresh;

function readPayloadData(payload: unknown): unknown {
  return typeof payload === "object" && payload !== null && "data" in payload ? payload.data : undefined;
}

export interface EdgeTlsFleetPanelProps {
  csrfToken: string;
  initialStatus: EdgeTlsFleetStatusDto | null;
  readFailed?: boolean;
}

/**
 * Per-Edge TLS generation convergence summary and manual fleet sync trigger
 * mounted on /admin/certificates.
 */
export function EdgeTlsFleetPanel({
  csrfToken,
  initialStatus,
  readFailed = false,
}: EdgeTlsFleetPanelProps) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.certificates.edgeTls;

  const [status, setStatus] = React.useState<EdgeTlsFleetStatusDto | null>(initialStatus);
  React.useEffect(() => {
    setStatus(initialStatus);
  }, [initialStatus]);

  const [syncing, setSyncing] = React.useState(false);
  const [syncError, setSyncError] = React.useState<ResolvedAdminApiError | null>(null);
  const [syncNotice, setSyncNotice] = React.useState<string | null>(null);
  const keys = React.useRef<KeptKeys>({});

  async function handleSyncFleet() {
    if (syncing) return;
    setSyncing(true);
    setSyncError(null);
    setSyncNotice(null);
    const body = "{}";

    try {
      const res = await fetch(SYNC_PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, "edge:tls-sync", body),
        },
        body,
      });
      settleKey(keys.current, "edge:tls-sync", res.status);

      const json: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setSyncError(resolveAdminApiError(m, json));
        return;
      }

      const directData = readPayloadData(json);
      const direct = directData !== undefined ? EdgeTlsFleetStatusDtoSchema.safeParse(directData) : null;
      if (direct?.success) {
        setStatus(direct.data);
      } else {
        const refreshRes = await fetch(STATUS_PATH, { method: "GET", cache: "no-store" });
        const refreshJson: unknown = await refreshRes.json().catch(() => null);
        const refreshed = refreshRes.ok ? EdgeTlsFleetStatusDtoSchema.safeParse(readPayloadData(refreshJson)) : null;
        if (refreshed?.success) {
          setStatus(refreshed.data);
        }
      }

      setSyncNotice(t.syncRequested);
      router.refresh();
    } catch {
      setSyncError(makeClientAdminError(m.errors.generic));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <Panel
      title={t.title}
      description={t.hint}
      actions={
        <Button type="button" variant="outline" disabled={syncing || readFailed} onClick={handleSyncFleet}>
          {syncing ? <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshIcon aria-hidden className="size-4" />}
          {syncing ? t.syncing : t.syncButton}
        </Button>
      }
    >
      {syncError ? (
        <div className="border-b px-5 py-3">
          <AdminApiErrorAlert error={syncError} />
        </div>
      ) : null}

      {syncNotice ? (
        <div className="border-b px-5 py-3">
          <Alert variant="ok" role="status">
            <AlertDescription>{syncNotice}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {readFailed ? (
        <div className="p-4">
          <LoadError m={m} />
        </div>
      ) : !status ? (
        <div className="p-4">
          <EmptyState title={t.empty} />
        </div>
      ) : (
        <>
          <Facts
            items={[
              {
                label: t.desiredGeneration,
                value: <span className="font-mono tabular-nums">{`#${status.desiredGeneration}`}</span>,
                context: t.desiredGenerationHint,
              },
              {
                label: t.convergedEdges,
                value: <span className="font-mono tabular-nums">{`${status.convergedEdges} / ${status.totalEdges}`}</span>,
                context: format(t.convergedEdgesHint, {
                  converged: status.convergedEdges,
                  total: status.totalEdges,
                }),
              },
              {
                label: t.fleetStatus,
                value: (
                  <StatusPill tone={status.allConverged ? "ok" : "warn"}>
                    {status.allConverged ? t.statuses.converged : t.statuses.pending}
                  </StatusPill>
                ),
                context:
                  status.totalEdges === 0
                    ? t.fleetStatusEmpty
                    : status.allConverged
                      ? t.fleetStatusConverged
                      : t.fleetStatusDiverged,
              },
            ]}
          />

          <div className="border-t">
            {status.edges.length === 0 ? (
              <div className="p-4">
                <EmptyState title={t.empty} />
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="whitespace-nowrap">{t.colHostname}</TableHead>
                    <TableHead className={`${FROM_SM} whitespace-nowrap`}>{t.colFaultDomain}</TableHead>
                    <TableHead className={`${FROM_SM} whitespace-nowrap text-right tabular-nums`}>{t.colGeneration}</TableHead>
                    <TableHead className="whitespace-nowrap">{t.colStatus}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {status.edges.map((edge) => (
                    <TableRow key={edge.hostId}>
                      <TableCell>
                        <div className="font-mono font-medium text-foreground whitespace-nowrap">{edge.hostname}</div>
                      </TableCell>
                      <TableCell className={FROM_SM}>
                        {edge.faultDomainId ? (
                          <span className="font-mono text-caption text-muted whitespace-nowrap">{edge.faultDomainId}</span>
                        ) : (
                          <span className="text-muted whitespace-nowrap">{t.unassigned}</span>
                        )}
                      </TableCell>
                      <TableCell className={`${FROM_SM} whitespace-nowrap text-right font-mono tabular-nums`}>
                        {`${edge.confirmedGeneration} / ${edge.desiredGeneration}`}
                      </TableCell>
                      <TableCell>
                        <StatusPill tone={edge.converged ? "ok" : "warn"}>
                          {edge.converged ? t.statuses.converged : t.statuses.pending}
                        </StatusPill>
                        {edge.lastError ? (
                          <p className="mt-1 text-caption text-down" role="alert">
                            {edge.lastError}
                          </p>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}
