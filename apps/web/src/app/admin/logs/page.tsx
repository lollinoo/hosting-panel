import { HOST_JOURNAL_SOURCES, PANEL_CONTAINERS } from "@hosting-panel/contracts";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerAdminSites } from "@/lib/server-api";
import { LOG_TAIL_CHOICES, logUnitName, logUrl, parseLogSource, parseTail } from "@/lib/admin-address";
import { SiteLogs } from "@/components/customer/site-logs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { NativeSelect } from "@/components/ui/native-select";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.logs.title);

type Search = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);

export default async function AdminLogsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const q = await searchParams;
  const [m, sites] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminSites()]);
  const t = m.admin.logs;
  const source = parseLogSource(one(q.source));
  const tail = parseTail(one(q.tail));
  const url = source ? logUrl(source, tail) : null;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {!sites && (
        <Alert variant="warning" role="alert">
          <AlertDescription>{t.sitesFailed}</AlertDescription>
        </Alert>
      )}
      <Panel title={t.panelTitle} description={t.services} link={{ href: "/admin/audit", label: t.auditLink }}>
        <div className="space-y-4 p-5">
          <form method="get" action="/admin/logs">
            <FieldRow columns="minmax(0,24rem) 8rem auto">
              <FieldRowField label={t.source} htmlFor="log-source">
                <NativeSelect id="log-source" name="source" defaultValue={one(q.source) ?? ""}>
                  <optgroup label={t.panelGroup}>
                    {PANEL_CONTAINERS.map((c) => (
                      <option key={c} value={c}>
                        {m.admin.health.components[c]}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label={t.hostGroup}>
                    {HOST_JOURNAL_SOURCES.map((u) => (
                      <option key={u} value={u}>
                        {logUnitName(m, u)}
                      </option>
                    ))}
                  </optgroup>
                  {sites && (
                    <optgroup label={t.sitesGroup}>
                      {sites.sites.map((s) => (
                        <option key={s.id} value={`site:${s.id}`}>
                          {format(t.siteOption, { name: s.name, owner: s.owner?.name ?? m.admin.health.unassigned })}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </NativeSelect>
              </FieldRowField>
              <FieldRowField label={t.tail} htmlFor="log-tail">
                <NativeSelect id="log-tail" name="tail" defaultValue={String(tail)}>
                  {LOG_TAIL_CHOICES.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </NativeSelect>
              </FieldRowField>
              <FieldRowActions>
                <Button type="submit">{t.show}</Button>
              </FieldRowActions>
            </FieldRow>
          </form>
          <p className="text-caption text-muted-foreground">{t.siteNote}</p>
          {url ? <SiteLogs key={url} url={url} admin journal={source?.kind === "journal"} /> : <p className="text-body text-muted-foreground">{t.choose}</p>}
        </div>
      </Panel>
    </div>
  );
}
