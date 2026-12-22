import Link from "@/components/customer/visit-path";
import { AppStackList } from "@/components/app-stacks/app-stack-list";
import { appsGate } from "@/components/app-stacks/apps-unavailable";
import { PageLoadError } from "@/components/shared/page-notice";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getAppStacks, getSiteAddresses } from "@/lib/customer-reads";
import { getCustomerContext, getSites } from "@/app/(customer)/sites/data";

const Add = ACTION_ICON.add;

// The tab says what the header says, so a support visit reads the visit too (DESIGN.md, "Applications during a visit"); the context is cached per request.
export async function generateMetadata() {
  const ctx = await getCustomerContext();
  return pageTitle((m) => (ctx.support || ctx.session.user.isServerAdmin ? m.apps.nav : m.apps.list.title));
}

export default async function AppsPage() {
  const ctx = await getCustomerContext();
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  if (ctx.loadError || !ctx.orgId) return <PageLoadError title={ctx.support || ctx.session.user.isServerAdmin ? m.apps.nav : m.apps.list.title} m={m} />;
  const [sites, r, siteAddresses] = await Promise.all([
    getSites(ctx.orgId),
    appsGate(ctx) === null ? getAppStacks(ctx.orgId) : null,
    getSiteAddresses(ctx.orgId),
  ]);
  if (sites === null && !r?.ok) return <PageLoadError title={ctx.support || ctx.session.user.isServerAdmin ? m.apps.nav : m.apps.list.title} m={m} />;
  const stacks = r?.ok ? r.data : [];
  const partial = sites === null || (r !== null && !r.ok && r.code !== "NOT_SUPPORTED");

  const title = ctx.support ? m.apps.nav : m.apps.list.title;
  return (
    <div className="space-y-6">
      <PageHeader
        title={title}
        actions={
          <Button asChild>
            <Link href="/apps/new">
              <Add aria-hidden="true" />
              {m.apps.list.create}
            </Link>
          </Button>
        }
      />
      {partial && (
        <Alert variant="warning" role="alert">
          <AlertDescription>{m.apps.list.partial}</AlertDescription>
        </Alert>
      )}
      {!(partial && (sites ?? []).length + stacks.length === 0) && (
        <AppStackList stacks={stacks} sites={sites ?? []} siteAddresses={siteAddresses} m={m} locale={locale} title={title} />
      )}
    </div>
  );
}
