"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { isTerminalOperationStatus, SUPPORTED_PHP_VERSIONS, type SiteStatus } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { DeleteSiteDialog } from "@/components/customer/delete-site-dialog";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { followOperation } from "@/lib/follow-operation";
import { randomUuid } from "@/lib/random-uuid";
import { deleteErrorMessage, siteChangeErrorMessage } from "@/lib/site-delete";
import { renewKeyAfter } from "@/lib/site-setup";

type Sent = { ok: true; operationId: string } | { ok: false; code: string; field?: string; reason?: string };
type Outcome = { tone: "ok" | "error"; text: string };
/** How an operation read ended: it finished, it is taking too long, or the read was refused (401, 403, 404; issue #397). */
type Ended = "succeeded" | "failed" | "slow" | "stopped" | { refused: number };

/** How long the page follows one change before it says to reload the page. */
const FOLLOW_LIMIT_MS = 5 * 60_000;

export function SiteActions({
  orgId,
  siteId,
  siteName,
  status,
  phpVersion,
  phpVersions,
  csrfToken,
  statusHint,
  statusExtra,
  progress,
  children,
  activity,
}: {
  orgId: string;
  siteId: string;
  siteName: string;
  status: SiteStatus;
  phpVersion: string;
  // What the site's own template accepts; an API that does not send it (older) leaves the supported versions.
  phpVersions?: readonly string[];
  csrfToken: string;
  /** What the "Stato" panel says about the site's state: that panel holds the power actions, which share state with the settings. */
  statusHint: string;
  /** Optional details appended inside the "Stato" panel below the status hint (e.g. hosting server fact during a support visit). */
  statusExtra?: ReactNode;
  /** The setup's progress, above the panels. */
  progress?: ReactNode;
  /** The panels beside "Stato" in the grid. */
  children?: ReactNode;
  /** The recent activity, full width under the grid. */
  activity?: ReactNode;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.site.manage;
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const alive = useRef(true);
  const stopFollowing = useRef<(() => void) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [php, setPhp] = useState(phpVersion);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      stopFollowing.current?.();
      stopFollowing.current = null;
    };
  }, []);

  const base = `${visitPath}/api/bff/orgs/${orgId}/managed-sites/${siteId}`;
  const canStart = status === "stopped";
  const canStopOrRestart = status === "ready" || status === "degraded";
  // The current version stays in the list even when the template no longer offers it, so the select never shows a
  // version the site does not run.
  const versions = [...new Set([...(phpVersions ?? SUPPORTED_PHP_VERSIONS), phpVersion])].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );

  // The key is kept after a 5xx or a lost reply, so retrying the same thing replays instead of repeating it.
  async function send(name: string, method: string, url: string, body: unknown): Promise<Sent> {
    const key = (keys.current[name] ??= randomUuid());
    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, "Idempotency-Key": key },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 202 && data?.data?.operationId) {
        delete keys.current[name];
        return { ok: true, operationId: data.data.operationId };
      }
      if (renewKeyAfter(res.status)) delete keys.current[name];
      const first = data?.error?.details?.[0];
      return { ok: false, code: refusalCode(data?.error?.code, first?.reason), field: first?.field, reason: first?.reason };
    } catch {
      return { ok: false, code: "" };
    }
  }

  // The same follow as the setup card (issue #329): a refused read ends it at once, as it is refused again.
  function finish(operationId: string): Promise<Ended> {
    return new Promise((resolve) => {
      const stop = followOperation({
        url: `${visitPath}/api/bff/orgs/${orgId}/operations/${operationId}`,
        intervalMs: 2000,
        immediate: false,
        limitMs: FOLLOW_LIMIT_MS,
        onOperation: (op) => {
          if (isTerminalOperationStatus(op.status)) resolve(op.status === "succeeded" ? "succeeded" : "failed");
        },
        // A read that could not be used is tried again; the page can be reloaded to see the final state.
        onTrouble: () => {},
        onRefused: (status) => resolve({ refused: status }),
        onGiveUp: () => resolve("slow"),
      });
      stopFollowing.current = () => {
        stop();
        resolve("stopped");
      };
    });
  }

  async function run(name: string, method: string, url: string, body: unknown) {
    setBusy(name);
    setOutcome(null);
    const sent = await send(name, method, url, body);
    if (!sent.ok) {
      // The one refusal that has its own sentence: the version is outside the site's template (issue #274).
      const notOffered = sent.code === "VALIDATION_ERROR" && sent.field === "phpVersion" && sent.reason === "not_in_options";
      setOutcome({ tone: "error", text: notOffered ? t.phpNotOffered : siteChangeErrorMessage(m, sent.code, sent.reason) });
      setBusy(null);
      return;
    }
    router.refresh();
    const result = await finish(sent.operationId);
    stopFollowing.current = null;
    if (!alive.current) return;
    if (typeof result === "object") {
      // Nothing more is read, and the buttons are free again: the person is told why, not that the change is slow.
      setOutcome({ tone: "error", text: result.refused === 401 ? m.errors.UNAUTHENTICATED : t.followStopped });
      setBusy(null);
      return;
    }
    setOutcome(
      result === "succeeded"
        ? { tone: "ok", text: t.done }
        : { tone: "error", text: result === "failed" ? t.failed : t.slow },
    );
    setBusy(null);
    router.refresh();
  }

  async function confirmDelete(confirmName: string): Promise<string | null> {
    const sent = await send(`delete:${confirmName}`, "DELETE", base, { confirmName });
    if (!sent.ok) return deleteErrorMessage(m, sent.code, sent.reason);
    router.push(visitPath + "/apps");
    return null;
  }

  // Only the actions the site's state allows are shown; while one runs, the others wait.
  const power = (action: "start" | "stop" | "restart") => {
    const Icon = ACTION_ICON[action];
    return (
      <Button type="button" variant="outline" disabled={busy !== null} onClick={() => run(action, "POST", `${base}/actions`, { action })}>
        <Icon aria-hidden />
        {busy === action ? t.working : t[action]}
      </Button>
    );
  };

  return (
    <div className="space-y-6">
      {progress}
      <div aria-live="polite">
        {outcome && (
          <Alert variant={outcome.tone === "error" ? "destructive" : "default"} role={outcome.tone === "error" ? "alert" : "status"}>
            <AlertDescription>{outcome.text}</AlertDescription>
          </Alert>
        )}
      </div>
      <div className="grid gap-5 md:grid-cols-2">
        <Panel
          title={m.site.overview.statusTitle}
          actions={
            canStart || canStopOrRestart ? (
              <>
                {canStart && power("start")}
                {canStopOrRestart && power("restart")}
                {canStopOrRestart && power("stop")}
              </>
            ) : undefined
          }
        >
          <p className="px-5 py-4 text-body text-muted">{statusHint}</p>
          {statusExtra ? <div className="border-t">{statusExtra}</div> : null}
        </Panel>
        {children}
      </div>
      {activity}
      <Panel title={t.title}>
        <div className="space-y-3 px-5 py-4">
          <p className="text-caption text-muted">{status === "stopped" ? t.phpStopped : t.phpHint}</p>
          <FieldRow columns="9rem auto">
            <FieldRowField label={t.phpVersion} htmlFor="site-php-version">
              <NativeSelect id="site-php-version" value={php} onChange={(e) => setPhp(e.target.value)} disabled={busy !== null}>
                {versions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </NativeSelect>
            </FieldRowField>
            <FieldRowActions>
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null || php === phpVersion || status === "deploying" || status === "maintenance" || status === "stopped"}
                onClick={() => run(`php:${php}`, "PATCH", `${base}/runtime`, { phpVersion: php })}
              >
                {busy?.startsWith("php:") ? t.working : t.phpApply}
              </Button>
            </FieldRowActions>
          </FieldRow>
        </div>
      </Panel>
      <Panel
        title={t.dangerTitle}
        description={t.dangerHint}
        className="border-down/30"
        actions={
          <Button type="button" variant="destructive" onClick={() => setDeleting(true)} disabled={busy !== null}>
            <ACTION_ICON.delete aria-hidden />
            {t.delete}
          </Button>
        }
      />
      <DeleteSiteDialog siteName={siteName} open={deleting} onOpenChange={setDeleting} onConfirm={confirmDelete} />
    </div>
  );
}
