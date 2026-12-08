"use client";

import { useRef, useState } from "react";
import type { AppStackComponentLogsDto } from "@hosting-panel/contracts";
import { zoneName } from "@/components/shared/local-time";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { appStackReadRefusalText } from "./app-stack-view";

export const APP_STACK_LOG_TAIL = 200;
type Lines = AppStackComponentLogsDto["lines"];

/** Recent lines of one component, loaded on request, newest first. `basePath` replaces the address of the application's own routes. */
export function AppStackLogs({
  orgId,
  stackId,
  componentKeys,
  basePath,
}: {
  orgId: string;
  stackId: string;
  componentKeys: string[];
  basePath?: string;
}) {
  const m = useMessages();
  const t = m.apps.logs;
  const locale = useLocale();
  const [key, setKey] = useState(componentKeys[0] ?? "");
  const [lines, setLines] = useState<Lines | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // The list stays usable while a read is on its way: an answer is shown only under the component it was asked for.
  const selected = useRef(key);
  const newest = useRef(0);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  // The lines carry no zone of their own: the list says once which zone they are in.
  const firstTime = lines?.find((l) => l.at)?.at ?? null;

  async function load() {
    const read = ++newest.current;
    setLoading(true);
    setError(null);
    try {
      const base = basePath ?? `/api/bff/orgs/${orgId}/app-stacks/${stackId}`;
      const res = await fetch(`${base}/components/${encodeURIComponent(key)}/logs?tail=${APP_STACK_LOG_TAIL}`, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      const current = selected.current === key;
      if (res.ok && Array.isArray(body?.data?.lines)) {
        if (current && body.data.componentKey === key) setLines([...(body.data.lines as Lines)].reverse());
      } else if (current) {
        // An ended session says to sign in; any other answer keeps the sentence of its status.
        setError(
          appStackReadRefusalText(m, res.status, body) ??
            (res.status === 503 ? t.unavailable : res.status === 404 ? t.notFound : res.status === 429 ? t.busy : t.error),
        );
      }
    } catch {
      if (selected.current === key) setError(t.error);
    } finally {
      if (newest.current === read) setLoading(false);
    }
  }

  function choose(next: string) {
    selected.current = next;
    setKey(next);
    setLines(null);
    setError(null);
  }

  if (componentKeys.length === 0) return <p className="text-sm text-muted-foreground">{t.noComponents}</p>;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor="app-logs-component">{t.component}</Label>
          <select
            id="app-logs-component"
            value={key}
            onChange={(e) => choose(e.target.value)}
            className="flex h-9 rounded-md border border-input bg-transparent px-3 text-sm"
          >
            {componentKeys.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </div>
        <Button type="button" variant="outline" onClick={load} disabled={loading || !key}>
          {lines === null ? t.load : t.refresh}
        </Button>
      </div>
      <p role="status" className="sr-only">
        {loading ? t.loading : ""}
      </p>
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {lines !== null &&
        (lines.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          <>
            {firstTime && <p className="text-xs text-muted-foreground">{format(t.zone, { zone: zoneName(firstTime, locale) })}</p>}
            <ol className="max-h-96 space-y-0.5 overflow-auto rounded-md border p-3 font-mono text-xs">
              {lines.map((l, i) => (
                <li key={i} className="flex gap-2 whitespace-pre-wrap break-all">
                  <span>{t.stream[l.stream]}</span>
                  {l.at && <time dateTime={l.at}>{date.format(new Date(l.at))}</time>}
                  {l.text}
                </li>
              ))}
            </ol>
          </>
        ))}
    </div>
  );
}
