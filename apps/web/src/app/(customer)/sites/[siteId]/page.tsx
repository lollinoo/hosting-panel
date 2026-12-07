import type { OperationDto, OperationKind, OperationStatus } from "@hosting-panel/contracts";
import { format, getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerOrgOperations } from "@/lib/server-api";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { CertificatePill } from "@/components/customer/certificate-pill";
import { fetchServerSiteDomains } from "@/lib/server-api";
import { siteHeaderView } from "@/lib/domain-view";
import { pageTitle } from "@/lib/page-title";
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

export const generateMetadata = () => pageTitle((m) => m.site.tabs.overview);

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

  const primary = site.domains.find((d) => d.isPrimary) ?? site.domains[0];
  const domains = await fetchServerSiteDomains(orgId, site.id); // null: the pills are left out, the page still works
  const now = new Date();
  const { main: mainDomain, secure, dnsWaiting } = siteHeaderView(domains?.domains ?? [], now);
  const origin = primary ? `${secure ? "https" : "http"}://${primary.hostname}` : null;
  const action = type && site.status === "ready" && origin ? type.headerAction(origin) : null;
  const External = ACTION_ICON.external;
  const newTab = <span className="sr-only"> {m.site.opensNewTab}</span>;
  const links = (
    <>
      {action && (
        <Button asChild>
          <a href={action.href} target="_blank" rel="noopener noreferrer">
            <External aria-hidden />
            {m.site[action.label]}
            {newTab}
          </a>
        </Button>
      )}
      {origin && (
        <Button asChild variant="outline">
          <a href={origin} target="_blank" rel="noopener noreferrer">
            <External aria-hidden />
            {m.site.visit}
            {newTab}
          </a>
        </Button>
      )}
    </>
  );
  const pills = (
    <>
      <StatusPill status={site.status} driftSummary={site.driftSummary} labels={m.site.status} />
      {mainDomain && <CertificatePill domain={mainDomain} primary={mainDomain} m={m} locale={locale} now={now} />}
      {mainDomain && dnsWaiting && <CertificatePill domain={dnsWaiting} primary={mainDomain} m={m} locale={locale} now={now} />}
    </>
  );

  const body = (
    <div className="space-y-6">
      {showProgress && (
        <SiteProgress
          orgId={orgId}
          siteId={site.id}
          csrfToken={session.csrfToken}
          initial={provision ? { id: provision.id, status: provision.status, steps: provision.steps, errorCode: provision.errorCode } : null}
          steps={type.progressSteps}
        />
      )}
      <div className="grid gap-5 md:grid-cols-2">
        <Panel title={m.site.overview.statusTitle}>
          <p className="px-5 py-4 text-body text-muted">{m.site.statusHint[labelKey]}</p>
        </Panel>

        <Panel title={m.site.overview.domainsTitle} link={{ href: `/sites/${site.id}/domains`, label: m.site.overview.manageDomains }}>
          {site.domains.length === 0 ? (
            <p className="px-5 py-4 text-body text-muted">{m.site.overview.noDomains}</p>
          ) : (
            <ul className="divide-y divide-border-soft text-body">
              {site.domains.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-4 px-5 py-2.5">
                  <span className="truncate font-medium">{d.hostname}</span>
                  <span className="shrink-0 text-muted">{m.site.domainStatus[d.status]}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {card}
      </div>
      <Panel title={m.site.overview.activityTitle}>
        {operations === null ? (
          <p role="alert" className="px-5 py-4 text-body text-down">{m.site.overview.activityLoadError}</p>
        ) : recent.length === 0 ? (
          <p className="px-5 py-4 text-body text-muted">{m.site.overview.noActivity}</p>
        ) : (
          <ul className="divide-y divide-border-soft text-body">
            {recent.map((op) => (
              <li key={op.id} className="flex items-center justify-between gap-4 px-5 py-2.5">
                <span>{format(m.site.activity[outcome(op.status)], { action: m.site.activity[ACTIVITY[op.kind]!] })}</span>
                <LocalTime iso={op.submittedAt} locale={locale} className="shrink-0 text-muted" />
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );

  // The actions and the settings share state (one change at a time, one outcome), so one component draws the header and
  // the settings around the page. A site that has no PHP (no runtime) has neither.
  if (site.phpVersion === null) {
    return (
      <div className="space-y-6">
        <PageHeader title={site.name} status={pills} actions={links} />
        {body}
      </div>
    );
  }
  return (
    <SiteActions
      orgId={orgId}
      siteId={site.id}
      siteName={site.name}
      status={site.status}
      phpVersion={site.phpVersion}
      phpVersions={site.phpVersions}
      csrfToken={session.csrfToken}
      pills={pills}
      links={links}
    >
      {body}
    </SiteActions>
  );
}
