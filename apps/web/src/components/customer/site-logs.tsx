"use client";

import { useCallback, useEffect, useState } from "react";
import type { SiteLogLineDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { LogView } from "@/components/ui/log-view";
import { errorMessage } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";

const Refresh = ACTION_ICON.refresh;

/**
 * Log viewer of a site (customer) or of any source (admin texts); `url` is the BFF address it loads; a journal has one panel.
 * With a `heading`, the viewer draws it in one row with the reload button, level with it, and a journal's one frame takes it
 * as its title and has no title bar of its own; with several streams each frame keeps its stream's name.
 */
export function SiteLogs({
  url,
  admin = false,
  journal = false,
  heading,
  headingLevel = 3,
}: {
  url: string;
  admin?: boolean;
  journal?: boolean;
  heading?: string;
  /** The level of the heading: 3 under a panel's own title, 2 on a page whose header is the h1. */
  headingLevel?: 2 | 3;
}) {
  const m = useMessages();
  const t = admin ? m.admin.logs.viewer : m.site.logs;
  const locale = useLocale();
  const [lines, setLines] = useState<SiteLogLineDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(url, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      if (res.ok && Array.isArray(body?.data)) setLines(body.data);
      else
        setError(
          body?.error?.code === "NODE_TUNNEL_OFFLINE"
            ? errorMessage(m, "NODE_TUNNEL_OFFLINE")
            : res.status === 503
              ? journal ? m.admin.logs.viewer.journalUnavailable : t.unavailable
              : admin && res.status === 404
                ? m.admin.logs.viewer.notFound
                : errorMessage(m, body?.error?.code ?? ""),
        );
    } catch {
      setError(m.errors.generic);
    } finally {
      setLoading(false);
    }
  }, [url, admin, journal, m, t.unavailable]);

  useEffect(() => {
    void load();
  }, [load]);

  const when = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  // Newest first. A line is plain text; one with a time puts it in the terminal's dim colour in front.
  const panel = (stream: SiteLogLineDto["stream"], title: string, bar = true, label = title) => {
    const own = (lines ?? []).filter((l) => l.stream === stream).reverse();
    return (
      <LogView
        label={label}
        title={bar ? title : undefined}
        lines={own.map((l) =>
          l.at ? (
            <>
              <time dateTime={l.at} className="text-term-dim">{when.format(new Date(l.at))} </time>
              {l.text}
            </>
          ) : (
            l.text
          ),
        )}
        empty={lines === null ? undefined : t.empty}
      />
    );
  };

  const reload = (
    <Button type="button" variant="outline" onClick={load} disabled={loading}>
      <Refresh aria-hidden />
      {loading ? t.loading : t.reload}
    </Button>
  );

  return (
    <div className="space-y-4">
      <p role="status" className="sr-only">
        {loading ? t.loading : error ? "" : t.loaded}
      </p>
      {heading ? (
        <div className="flex items-center justify-between gap-3">
          {headingLevel === 2 ? (
            <h2 className="text-body font-medium text-foreground">{heading}</h2>
          ) : (
            <h3 className="text-body font-medium text-foreground">{heading}</h3>
          )}
          {reload}
        </div>
      ) : (
        <div className="flex justify-end">{reload}</div>
      )}
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {!error && journal && panel("stdout", m.admin.logs.viewer.journal, !heading, heading)}
      {!error && !journal && (
        <div className="grid gap-5 lg:grid-cols-2">
          {panel("stdout", t.visits)}
          {panel("stderr", t.errors)}
        </div>
      )}
    </div>
  );
}
