import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerAudit } from "@/lib/server-api";
import { AUDIT_TRAIL_MAX, auditHref, parseTrail, type AuditFilters as Filters } from "@/lib/admin-address";
import { AuditTable } from "@/components/admin/audit-table";
import { AuditFilters } from "@/components/admin/audit-filters";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { ErrorState } from "@/components/ui/states";
import { Pager } from "@/components/ui/pager";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.audit.title);

type Search = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (typeof v === "string" && v ? v : undefined);

export default async function AdminAuditPage({ searchParams }: { searchParams: Promise<Search> }) {
  const q = await searchParams;
  const filters: Filters = {};
  for (const k of ["organizationId", "action", "from", "to", "impersonation"] as const) if (one(q[k])) filters[k] = one(q[k]);
  const trail = parseTrail(one(q.trail));
  const cursor = trail.at(-1);
  const [m, result] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerAudit(cursor ? { ...filters, cursor } : filters),
  ]);
  const t = m.admin.audit;
  const next = result.ok && result.page?.hasMore && result.page.nextCursor ? result.page.nextCursor : null;
  // At page AUDIT_TRAIL_MAX the trail stops growing: the admin narrows the range instead.
  const atLimit = trail.length + 1 >= AUDIT_TRAIL_MAX;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <Panel title={t.cardTitle} description={t.cardHint}>
        <div className="p-5">
          <AuditFilters key={JSON.stringify(filters)} initial={filters} />
        </div>
        {result.ok ? (
          <>
            <div className="border-t">
              <AuditTable initialEvents={result.data} />
            </div>
            <Pager
              label={t.pages}
              page={format(t.pageOf, { n: trail.length + 1 })}
              previous={trail.length > 0 ? { href: auditHref(filters, trail.slice(0, -1)), label: t.previous } : undefined}
              next={next && !atLimit ? { href: auditHref(filters, [...trail, next]), label: t.next } : undefined}
            />
            {next && atLimit && <p className="px-5 pb-4 text-caption text-muted-foreground">{t.narrow}</p>}
          </>
        ) : (
          <div className="border-t p-5">
            {result.status === 400 ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{t.filtersInvalid}</AlertDescription>
              </Alert>
            ) : (
              <ErrorState title={t.loadFailedTitle} body={t.loadFailedBody} />
            )}
          </div>
        )}
      </Panel>
    </div>
  );
}
