import Link from "@/components/customer/visit-path";
import type { AppStackSummaryDto, SiteSummaryDto } from "@hosting-panel/contracts";
import { StatusPill } from "@/components/customer/status-pill";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FOCUS_RING } from "@/components/ui/focus";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format, type Locale, type Messages } from "@/i18n";
import { cn } from "@/lib/utils";
import { StackStatusBadge } from "./app-stack-status";
import { appEntries, appHref, appKindLabel, type AppEntry } from "./app-stack-view";

/** Below `sm` the table keeps the name and the status; the type and the address join them at `sm`, the date at `md`. */
const Add = ACTION_ICON.add;
const External = ACTION_ICON.external;

const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

/** The address a row shows: a stack's own hostname, or the site's primary domain when it has one. */
function addressOf(e: AppEntry, siteAddresses: Readonly<Record<string, string>>): string | null {
  if (e.kind === "stack") return e.stack.primaryHostname;
  return Object.hasOwn(siteAddresses, e.id) ? siteAddresses[e.id]! : null;
}

export function AppStackList({
  stacks,
  sites = [],
  siteAddresses = {},
  m,
  locale,
  title,
}: {
  stacks: readonly AppStackSummaryDto[];
  sites?: readonly SiteSummaryDto[];
  siteAddresses?: Readonly<Record<string, string>>;
  m: Messages;
  locale: Locale;
  /** The region's name: the page's own title (in a support visit "Applications", not "Your applications"). */
  title?: string;
}) {
  const t = m.apps.list;
  const rows = appEntries(sites, stacks, locale);
  if (rows.length === 0) {
    return (
      <EmptyState
        title={t.empty}
        body={m.shell.emptyBody}
        action={
          <Button asChild>
            <Link href="/apps/new">
              <Add aria-hidden="true" />
              {t.create}
            </Link>
          </Button>
        }
      />
    );
  }
  // A column that no row could fill is left out, not drawn as a column of dashes.
  const showKind = rows.some((e) => appKindLabel(m, e) !== null);
  const showAddress = rows.some((e) => addressOf(e, siteAddresses) !== null);
  const updated = (e: AppEntry) => (e.kind === "stack" ? e.stack : e.site).updatedAt;
  return (
    <section aria-label={title ?? t.title} className="overflow-hidden rounded-lg border bg-surface [&_tr>:first-child]:pl-5 [&_tr>:last-child]:pr-5">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.col.name}</TableHead>
            <TableHead>{t.col.status}</TableHead>
            {showKind && <TableHead className={FROM_SM}>{t.col.version}</TableHead>}
            {showAddress && <TableHead className={FROM_SM}>{t.col.address}</TableHead>}
            <TableHead className={cn("text-right", FROM_MD)}>{t.col.updated}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((e) => {
            const kind = appKindLabel(m, e);
            const address = addressOf(e, siteAddresses);
            return (
              <TableRow key={`${e.kind}:${e.id}`}>
                <TableCell>
                  <Link href={appHref(e.kind, e.id)} className={cn("font-medium text-foreground hover:underline", FOCUS_RING)}>
                    {e.name}
                  </Link>
                </TableCell>
                <TableCell>
                  {e.kind === "stack" ? <StackStatusBadge status={e.stack.status} m={m} /> : <StatusPill status={e.site.status} labels={m.site.status} />}
                  {e.kind === "stack" && e.stack.unhealthyCount > 0 && (
                    <p className="mt-1 text-caption text-warn">{format(e.stack.unhealthyCount === 1 ? t.unhealthyOne : t.unhealthy, { n: e.stack.unhealthyCount })}</p>
                  )}
                </TableCell>
                {showKind && (
                  <TableCell className={FROM_SM}>
                    {kind !== null && <Tag>{kind}</Tag>}
                    {/* The version that runs, as the detail shows it: not one asked for and not installed. */}
                    {e.kind === "stack" && (
                      <span className="ml-2 text-caption text-muted">
                        {format(m.apps.catalog.version, { n: (e.stack.installed ?? e.stack).templateVersionNumber })}
                      </span>
                    )}
                  </TableCell>
                )}
                {showAddress && (
                  <TableCell className={FROM_SM}>
                    {address !== null ? (
                      // https: the list's rows carry no certificate state (the site layout reads the domains for it), so the link assumes TLS.
                      <a
                        href={`https://${address}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={cn("inline-flex items-center gap-1 text-accent hover:underline", FOCUS_RING)}
                      >
                        {address}
                        <External aria-hidden="true" className="size-3.5" />
                      </a>
                    ) : e.kind === "stack" ? (
                      <span className="text-muted">{t.noAddress}</span>
                    ) : null}
                  </TableCell>
                )}
                <TableCell className={cn("text-right tabular-nums", FROM_MD)}>
                  <LocalTime iso={updated(e)} locale={locale} />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </section>
  );
}
