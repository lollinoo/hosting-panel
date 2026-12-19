import Link from "next/link";
import type { OperationDto, OperationKind, OperationStatus } from "@hosting-panel/contracts";
import { format, getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerAdminSite, fetchServerAdminSiteAvailability, fetchServerOrgOperations } from "@/lib/server-api";
import { Facts, type Fact } from "@/components/ui/facts";
import { FOCUS_RING } from "@/components/ui/focus";
import { Panel } from "@/components/ui/panel";
import { cn } from "@/lib/utils";
import { pageTitle } from "@/lib/page-title";
import { SiteAvailabilityPanel } from "@/components/admin/site-availability-panel";
import { SiteProgress } from "@/components/customer/site-progress";
import { toSiteStatusView } from "@/components/customer/status-pill";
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
  const { orgId, session, capabilities, support } = await getCustomerContext();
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
  // Hosting server metadata is admin-only and is read exclusively during an active administrator support visit.
  const [operations, setup, adminSite, adminSiteAvailability] = await Promise.all([
    fetchServerOrgOperations(orgId, { resourceIds: [...ids], kinds: ACTIVITY_KINDS, limit: RECENT_ACTIVITY }),
    fetchServerOrgOperations(orgId, { resourceIds: [site.id], kinds: ["site.provision"], limit: 1 }),
    support ? fetchServerAdminSite(site.id).catch(() => null) : Promise.resolve(null),
    support ? fetchServerAdminSiteAvailability(site.id).catch(() => null) : Promise.resolve(null),
  ]);
  const availabilityPanel =
    support && adminSiteAvailability?.ok ? (
      <SiteAvailabilityPanel
        siteId={site.id}
        siteName={site.name}
        initialAvailability={adminSiteAvailability.data}
        csrfToken={session.csrfToken}
        m={m}
      />
    ) : null;
  const serverFact: Fact | null = adminSite?.hostHostname
    ? {
        label: m.site.overview.serverLabel,
        value: adminSite.hostId ? (
          <Link
            href={`/admin/hosts/${encodeURIComponent(adminSite.hostId)}`}
            className={cn("font-mono text-foreground hover:underline", FOCUS_RING)}
          >
            {adminSite.hostHostname}
          </Link>
        ) : (
          <span className="font-mono">{adminSite.hostHostname}</span>
        ),
        ...(adminSite.faultDomainName ? { context: adminSite.faultDomainName } : {}),
      }
    : null;
  const serverFacts = serverFact ? <Facts items={[serverFact]} /> : null;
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

  const progressCard = showProgress ? (
    <SiteProgress
      orgId={orgId}
      siteId={site.id}
      csrfToken={session.csrfToken}
      initial={provision ? { id: provision.id, status: provision.status, steps: provision.steps, errorCode: provision.errorCode } : null}
      steps={type.progressSteps}
    />
  ) : null;
  const domainsPanel = (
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
  );
  const activity = (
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
  );
  const statusHint = m.site.statusHint[labelKey];

  // The power actions sit in the "Stato" panel and share state with the settings (one change at a time, one outcome), so
  // one component draws them around the page. A site that has no PHP (no runtime) has neither.
  if (site.phpVersion === null) {
    return (
      <div className="space-y-6">
        {progressCard}
        <div className="grid gap-5 md:grid-cols-2">
          <Panel title={m.site.overview.statusTitle}>
            <p className="px-5 py-4 text-body text-muted">{statusHint}</p>
            {serverFacts ? <div className="border-t">{serverFacts}</div> : null}
          </Panel>
          {domainsPanel}
          {card}
        </div>
        {availabilityPanel}
        {activity}
      </div>
    );
  }
  const siteActions = (
    <SiteActions
      orgId={orgId}
      siteId={site.id}
      siteName={site.name}
      status={site.status}
      phpVersion={site.phpVersion}
      phpVersions={site.phpVersions}
      csrfToken={session.csrfToken}
      statusHint={statusHint}
      statusExtra={serverFacts}
      progress={progressCard}
      activity={activity}
    >
      {domainsPanel}
      {card}
    </SiteActions>
  );
  if (!availabilityPanel) return siteActions;
  return (
    <div className="space-y-6">
      {siteActions}
      {availabilityPanel}
    </div>
  );
}
