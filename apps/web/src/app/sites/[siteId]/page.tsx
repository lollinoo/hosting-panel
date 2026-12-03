import type { OperationDto, OperationKind, OperationStatus } from "@hosting-panel/contracts";
import { format, getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerOrgOperations } from "@/lib/server-api";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SiteProgress } from "@/components/customer/site-progress";
import { StatusPill, toSiteStatusView } from "@/components/customer/status-pill";
import { SiteActions } from "@/components/customer/site-actions";
import { LoadError } from "@/components/shared/load-error";
import { LocalTime } from "@/components/shared/local-time";
import { showSetupProgress } from "@/lib/site-setup";
import { findWebSiteType } from "@/site-types";
import { getCustomerContext, getSite } from "../data";

// Only operations a site owner would recognise; anything else is not shown.
const ACTIVITY: Partial<Record<OperationKind, keyof Messages["site"]["activity"]>> = {
  "site.provision": "provision",
  "site.deploy": "deploy",
  "service.deploy": "deploy",
  "service.restart": "restart",
  "service.stop": "stop",
  "site.domains": "domains",
  "site.wordpress.update": "wordpressUpdate",
  "site.wordpress.import": "wordpressImport",
};

const ACTIVITY_KINDS = Object.keys(ACTIVITY) as OperationKind[];
const RECENT_ACTIVITY = 5;

const outcome = (s: OperationStatus) =>
  s === "succeeded" ? "done" : s === "failed" || s === "cancelled" ? "failed" : "running";

export default async function SiteOverviewPage({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { orgId, session, capabilities } = await getCustomerContext();
  const result = await getSite(orgId, siteId);
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  if (!result.ok) return result.outcome === "error" ? <LoadError m={m} /> : null; // a 404 is the layout's page
  if (!orgId) return null;
  const site = result.data;

  const ids = new Set([site.id, ...site.services.map((s) => s.id), ...site.domains.map((d) => d.id)]);
  // The organization's newest operations are mostly nightly backups of every site, so the page does not read them and keep
  // what is its own (issue #337): the API reads the site's ids and the kinds shown, and the setup is read on its own, so a
  // failed setup keeps its progress card and its retry button however many backups ran after it. The filtering below stays,
  // so an answer that did not apply the filters still shows only what belongs here.
  const [operations, setup] = await Promise.all([
    fetchServerOrgOperations(orgId, { resourceIds: [...ids], kinds: ACTIVITY_KINDS, limit: RECENT_ACTIVITY }),
    fetchServerOrgOperations(orgId, { resourceIds: [site.id], kinds: ["site.provision"], limit: 1 }),
  ]);
  const recent = (operations ?? [])
    .filter((op: OperationDto) => ids.has(op.resourceId) && ACTIVITY[op.kind])
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
    .slice(0, RECENT_ACTIVITY);
  const provision = (setup ?? [])
    .filter((op: OperationDto) => op.kind === "site.provision" && op.resourceId === site.id)
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
  const type = findWebSiteType(site.siteType);
  // Only the setup shows here; restarts and PHP changes report through the Manage card.
  const showProgress = type !== null && showSetupProgress(site.status, provision?.status);
  const { labelKey } = toSiteStatusView(site.status, site.driftSummary);
  const card = type?.OverviewCard && type.available(capabilities) ? await type.OverviewCard({ orgId, siteId: site.id, m, locale }) : null;

  return (
    <div className="grid gap-6 md:grid-cols-2">
      {showProgress && (
        <div className="md:col-span-2">
          <SiteProgress
            orgId={orgId}
            siteId={site.id}
            csrfToken={session.csrfToken}
            initial={provision ? { id: provision.id, status: provision.status, steps: provision.steps, errorCode: provision.errorCode } : null}
            steps={type.progressSteps}
          />
        </div>
      )}
      {site.phpVersion !== null && (
        <div className="md:col-span-2">
          <SiteActions
            orgId={orgId}
            siteId={site.id}
            siteName={site.name}
            status={site.status}
            phpVersion={site.phpVersion}
            phpVersions={site.phpVersions}
            csrfToken={session.csrfToken}
          />
        </div>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{m.site.overview.statusTitle}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <StatusPill status={site.status} driftSummary={site.driftSummary} labels={m.site.status} />
          <p className="text-sm text-muted-foreground">{m.site.statusHint[labelKey]}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{m.site.overview.domainsTitle}</CardTitle>
        </CardHeader>
        <CardContent>
          {site.domains.length === 0 ? (
            <CardDescription>{m.site.overview.noDomains}</CardDescription>
          ) : (
            <ul className="divide-y text-sm">
              {site.domains.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-4 py-2">
                  <span className="truncate font-medium">{d.hostname}</span>
                  <span className="shrink-0 text-muted-foreground">{m.site.domainStatus[d.status]}</span>
                </li>
              ))}
            </ul>
          )}
          <Link href={`/sites/${site.id}/domains`} className="mt-3 inline-block text-sm font-medium text-primary underline-offset-4 hover:underline">
            {m.site.overview.manageDomains}
          </Link>
        </CardContent>
      </Card>

      {card}
      <Card className="md:col-span-2">
        <CardHeader>
          <CardTitle className="text-base">{m.site.overview.activityTitle}</CardTitle>
        </CardHeader>
        <CardContent>
          {operations === null ? (
            <CardDescription role="alert">{m.site.overview.activityLoadError}</CardDescription>
          ) : recent.length === 0 ? (
            <CardDescription>{m.site.overview.noActivity}</CardDescription>
          ) : (
            <ul className="divide-y text-sm">
              {recent.map((op) => (
                <li key={op.id} className="flex items-center justify-between gap-4 py-2">
                  <span>
                    {format(m.site.activity[outcome(op.status)], { action: m.site.activity[ACTIVITY[op.kind]!] })}
                  </span>
                  <LocalTime iso={op.submittedAt} locale={locale} className="shrink-0 text-muted-foreground" />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
