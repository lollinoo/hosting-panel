import Link from "next/link";
import { redirect } from "next/navigation";
import { CertificateAlerts } from "@/components/admin/certificate-alerts";
import { CustomerSiteLimits } from "@/components/admin/customer-site-limits";
import { SitesCatalog } from "@/components/admin/sites-catalog";
import { SitesTable } from "@/components/admin/sites-table";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminAppStacks, fetchServerAdminSites, fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.sites.title);

export default async function AdminSitesPage({ searchParams }: { searchParams: Promise<{ support?: string; olderSettings?: string }> }) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, list, { support, olderSettings }, me] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerAdminSites(),
    searchParams,
    fetchServerMe(),
  ]);
  const t = m.admin.sites;
  const stacksOn = me?.platformCapabilities?.applicationStacksAvailable === true;
  // Only the applications that run with settings of an earlier release (#172): the sites have none, so they are not listed.
  const olderOnly = stacksOn && olderSettings === "true";
  const stacks = stacksOn ? await fetchServerAdminAppStacks({ olderSettings: olderOnly }) : null;
  const stacksFailed = stacks !== null && !stacks.ok && stacks.code !== "NOT_SUPPORTED";

  const alertsBanner = (
    <>
      {support === "ended" && (
        <Alert role="status">
          <AlertDescription>{t.support.ended}</AlertDescription>
        </Alert>
      )}
      {list && <CertificateAlerts alerts={list.certificateAlerts} />}
      {list && stacksFailed && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{t.stacksLoadError}</AlertDescription>
        </Alert>
      )}
    </>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          list ? (
            <Button asChild>
              <Link href="/admin/sites/new">
                <ACTION_ICON.add aria-hidden />
                {t.newApp}
              </Link>
            </Button>
          ) : null
        }
      />
      {list ? (
        <SitesCatalog
          sitesCount={list.sites.length}
          stacksCount={stacks?.ok ? stacks.data.stacks.length : 0}
          customersCount={list.customers.length}
          alertsBanner={alertsBanner}
          limitsContent={<CustomerSiteLimits customers={list.customers} csrfToken={session.csrfToken} applications={stacksOn} />}
          listPanel={
            <>
              <Panel
                title={t.listTitle}
                actions={
                  stacksOn ? (
                    <Button asChild variant={olderOnly ? "default" : "outline"}>
                      <Link href={olderOnly ? "/admin/sites" : "/admin/sites?olderSettings=true"}>
                        <ACTION_ICON.filter aria-hidden />
                        {olderOnly ? t.olderFilterOn : t.olderFilterOff}
                      </Link>
                    </Button>
                  ) : undefined
                }
              >
                {olderOnly && stacksFailed ? null : (
                  <>
                    {olderOnly && <p className="border-b px-5 py-3 text-caption text-muted">{t.olderFilterNote}</p>}
                    <SitesTable
                      sites={olderOnly ? [] : list.sites}
                      stacks={stacks?.ok ? stacks.data.stacks : []}
                      customers={list.customers}
                      csrfToken={session.csrfToken}
                      olderOnly={olderOnly}
                    />
                  </>
                )}
              </Panel>
              {stacks?.ok && stacks.data.truncated && <p className="text-body text-muted-foreground">{t.stacksTruncated}</p>}
            </>
          }
        />
      ) : (
        <div className="space-y-4">
          {alertsBanner}
          <Alert variant="destructive" role="alert">
            <AlertDescription>{t.loadError}</AlertDescription>
          </Alert>
        </div>
      )}
    </div>
  );
}
