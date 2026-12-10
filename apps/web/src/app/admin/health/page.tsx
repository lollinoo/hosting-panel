import { redirect } from "next/navigation";
import { Users } from "lucide-react";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminAlerts, fetchServerAdminHealth } from "@/lib/server-api";
import { alertLink, alertText } from "@/lib/admin-alerts";
import { formatSize } from "@/lib/file-browser";
import { HealthTopBar } from "@/components/admin/health-top-bar";
import { PartsTable, ServicesTable, SitesTable } from "@/components/admin/health-tables";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { AlertRow } from "@/components/ui/alert-row";
import { Meter } from "@/components/ui/meter";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { TaskTile } from "@/components/ui/task-tile";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.health.title);

/**
 * The administrator's Health page: the three things an administrator does next, then the alerts and the disks, then the panel's
 * parts, the host's services and each site's container. The time of the check and the button to check again are in the top bar.
 */
export default async function AdminHealthPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, health, alerts] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerAdminHealth(),
    fetchServerAdminAlerts(),
  ]);
  const t = m.admin.health;
  const L = m.common.dateLocale;
  const csrfToken = session.csrfToken;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <HealthTopBar checkedAt={health?.generatedAt ?? null} />
      <div className="grid gap-3 md:grid-cols-3">
        <TaskTile href="/admin/sites/new" icon={ACTION_ICON.domain} title={t.tasks.newApp.title} description={t.tasks.newApp.description} />
        <TaskTile href="/admin/users" icon={Users} title={t.tasks.users.title} description={t.tasks.users.description} />
        <TaskTile href="/admin/certificates" icon={ACTION_ICON.certificate} title={t.tasks.certificates.title} description={t.tasks.certificates.description} />
      </div>
      {!health ? (
        <ErrorState title={t.loadFailed} body={t.loadFailedBody} />
      ) : (
        <>
          <div className="grid gap-5 lg:grid-cols-3">
            <Panel title={t.alertsTitle} className="lg:col-span-2">
              {!alerts ? (
                <div className="p-5">
                  <ErrorState title={t.alertsFailed} body={t.alertsFailedBody} />
                </div>
              ) : alerts.length === 0 ? (
                <div className="p-5">
                  <EmptyState title={t.noAlerts} />
                </div>
              ) : (
                <div className="divide-y divide-border-soft">
                  {alerts.map((a, i) => {
                    const link = alertLink(a);
                    return (
                      <AlertRow
                        key={`${a.kind}:${a.subject}:${i}`}
                        tone={a.severity === "critical" ? "down" : "warn"}
                        status={t.severity[a.severity]}
                        action={link ? { href: link.href, label: t[link.label] } : undefined}
                      >
                        {alertText(m, a)}
                      </AlertRow>
                    );
                  })}
                </div>
              )}
            </Panel>

            <Panel title={t.disksTitle}>
              {health.disks.length === 0 ? (
                <div className="p-5">
                  <EmptyState title={t.noDisks} body={t.noDisksBody} />
                </div>
              ) : (
                <ul className="divide-y divide-border-soft">
                  {health.disks.map((d) => {
                    const names = d.paths.map((p) => t.disks[p]).join(", ");
                    return (
                      <li key={d.paths.join("+")} className="space-y-2 px-5 py-3">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                          <span className="min-w-0 text-body text-foreground">{names}</span>
                          <span className="whitespace-nowrap text-caption text-muted tabular-nums">
                            {format(m.admin.host.usedOf, { used: formatSize(Number(d.usedBytes), L), total: formatSize(Number(d.totalBytes), L) })}
                          </span>
                        </div>
                        <Meter value={d.usedPercent} label={names} />
                      </li>
                    );
                  })}
                </ul>
              )}
            </Panel>
          </div>

          <Panel title={t.partsTitle}>
            <PartsTable parts={health.components} csrfToken={csrfToken} />
          </Panel>

          <Panel title={t.services.title}>
            {!health.hostServices ? (
              <div className="p-5">
                <ErrorState title={t.services.unreadable} body={t.services.unreadableBody} />
              </div>
            ) : (
              <ServicesTable services={health.hostServices} csrfToken={csrfToken} />
            )}
          </Panel>

          <Panel title={t.sitesTitle}>
            {health.siteContainers.length === 0 ? (
              <div className="p-5">
                <EmptyState title={t.noSites} />
              </div>
            ) : (
              <SitesTable sites={health.siteContainers} csrfToken={csrfToken} />
            )}
          </Panel>
        </>
      )}
    </div>
  );
}
