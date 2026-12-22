"use client";

import { useEffect, useRef } from "react";
import Link from "@/components/customer/visit-path";
import { useRouter } from "next/navigation";
import type { SiteWordpressImportDto } from "@hosting-panel/contracts";
import { ImportProgress, useImportFollow } from "@/components/customer/wordpress-import";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { formatDate } from "@/lib/file-browser";

/** "Import a site" in the WordPress tab: the way in, the last outcome, or the running import. */
export function WordpressImportCard({
  basePath,
  importHref,
  initial,
}: {
  basePath: string;
  importHref: string;
  initial: SiteWordpressImportDto;
}) {
  const router = useRouter();
  const { data, slow, pageError } = useImportFollow(basePath, initial);
  const op = data.runningOperation;
  const wasRunning = useRef(initial.runningOperation !== null);

  // At the end the tab loads again, with the WordPress state the import left.
  useEffect(() => {
    if (wasRunning.current && op === null) {
      wasRunning.current = false;
      router.refresh();
    }
  }, [op, router]);

  return <WordpressImportCardView data={data} slow={slow} pageError={pageError} importHref={importHref} />;
}

/** The card as shown; `slow` and `pageError` are the wizard's own sentences (R171.2). */
export function WordpressImportCardView({
  data,
  slow,
  pageError,
  importHref,
}: {
  data: SiteWordpressImportDto;
  slow: boolean;
  pageError: string | null;
  importHref: string;
}) {
  const m = useMessages();
  const t = m.site.wordpress.import;
  const op = data.runningOperation;
  const last = data.lastImport;
  const action = (
    <Link href={importHref} className={buttonVariants({ variant: op ? "outline" : "default" })}>
      {op ? <ACTION_ICON.open aria-hidden /> : <ACTION_ICON.import aria-hidden />}
      {op ? t.card.follow : t.card.start}
    </Link>
  );
  return (
    <Panel title={t.card.title} actions={action}>
      <div className="space-y-3 p-5 text-body">
        {pageError && (
          <Alert variant="destructive">
            <AlertDescription>{pageError}</AlertDescription>
          </Alert>
        )}
        {op ? (
          <>
            <p>{t.card.running}</p>
            <ImportProgress operation={op} />
            {slow && <p className="text-muted">{t.progress.slow}</p>}
          </>
        ) : (
          <>
            <p>{t.card.body}</p>
            {last && (
              <p className="text-muted" suppressHydrationWarning>
                {format(t.card.last, { date: formatDate(last.finishedAt, m.common.dateLocale), result: t.card.result[last.outcome] })}
              </p>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}
