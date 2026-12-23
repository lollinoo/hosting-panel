import { ImpersonationBanner } from "@/components/customer/impersonation-banner";
import { VisitPath } from "@/components/customer/visit-path";
import { visitPrefix } from "@/lib/impersonation";
import { appsGate } from "@/components/app-stacks/apps-unavailable";
import { appEntries, appLinks } from "@/components/app-stacks/app-stack-view";
import { CustomerSwitcher } from "@/components/customer/account-switcher";
import { CompanyTabs } from "@/components/customer/company-tabs";
import { CustomerBreadcrumb } from "@/components/customer/customer-breadcrumb";
import { CustomerSearchProvider } from "@/components/customer/customer-search";
import { CustomerSidebarNav } from "@/components/customer/customer-sidebar";
import { siteNavKind, unknownSiteNav } from "@/components/customer/site-nav";
import { SupportBanner } from "@/components/customer/support-banner";
import { AppShell, Sidebar } from "@/components/layout/app-shell";
import { SearchTrigger } from "@/components/layout/search";
import { SidebarFooter } from "@/components/layout/sidebar-footer";
import { CustomerBrandHeader } from "@/components/shared/brand-mark";
import { PageLoadError } from "@/components/shared/page-notice";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerOwnerBranding } from "@/lib/server-api";
import { getAppStacks } from "@/lib/customer-reads";
import { getCustomerContext, getSites } from "./data";

/**
 * The customer console around /sites, /apps and the account pages, in the shared shell (DESIGN.md, "The shell"). A failed list
 * read only leaves that kind out of the switcher: each page reads and reports its own data. When /v1/me failed the frame still
 * shows, with the load error in its `main`, unless the page answers for that itself (`pageHandlesLoadError`: the account pages,
 * which do not depend on the customer's applications).
 */
export async function CustomerLayout({ children, pageHandlesLoadError = false }: { children: React.ReactNode; pageHandlesLoadError?: boolean }) {
  const ctx = await getCustomerContext();
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  const [sites, stacks, editor] = ctx.loadError
    ? [null, null, null]
    : await Promise.all([
      getSites(ctx.orgId),
      ctx.orgId !== null && appsGate(ctx) === null ? getAppStacks(ctx.orgId) : null,
      ctx.owner && ctx.orgId ? fetchServerOwnerBranding(ctx.orgId) : null,
    ]);
  const branding = !!editor?.ok && (editor.data.delegation.identity || editor.data.delegation.access);
  const apps = appLinks(m, appEntries(sites ?? [], stacks?.ok ? stacks.data : [], locale));
  // What each site's pages depend on, worked out here because the site types are read on the server only.
  const siteNav = Object.fromEntries((sites ?? []).map((s) => [s.id, siteNavKind(s.siteType, ctx.capabilities)]));
  const { csrfToken, user, impersonation } = ctx.session;

  const content = (
    <CustomerSearchProvider siteNav={siteNav} branding={branding} apps={apps} notifications={!ctx.support} visit={Boolean(ctx.support)}>
      {!user.isServerAdmin && !impersonation && !ctx.session.dedicated ? <CompanyTabs /> : null}
      <AppShell
        sidebar={
          <Sidebar
            switcher={
              <>
                <CustomerBrandHeader />
                <CustomerSwitcher canSwitch={ctx.canSwitch} customerName={ctx.orgName} apps={apps} support={ctx.support} csrfToken={csrfToken} />
              </>
            }
            footer={
              impersonation ? null : <SidebarFooter
                who={ctx.support ? "admin" : "customer"}
                customerName={ctx.orgName}
                name={ctx.userName ?? user.name}
                email={user.email}
                csrfToken={csrfToken}
              />
            }
          >
            <CustomerSidebarNav
              branding={branding}
              apps={apps}
              siteNav={siteNav}
              unknownSite={unknownSiteNav(ctx.capabilities)}
              notifications={!ctx.support}
              visit={Boolean(ctx.support)}
            />
          </Sidebar>
        }
        breadcrumb={<CustomerBreadcrumb apps={apps} visit={Boolean(ctx.support)} />}
        search={<SearchTrigger variant="compact" />}
        notice={impersonation ? <ImpersonationBanner visit={{
          id: impersonation.id, expiresAt: impersonation.expiresAt,
          organizationId: impersonation.organizationId, organizationName: impersonation.organizationName,
          userId: user.id, name: user.name, email: user.email,
        }} csrfToken={csrfToken} /> : ctx.support ? <SupportBanner support={ctx.support} csrfToken={csrfToken} /> : undefined}
      >
        {ctx.loadError && !pageHandlesLoadError ? <PageLoadError title={m.apps.list.title} m={m} /> : children}
      </AppShell>
    </CustomerSearchProvider>
  );
  return impersonation ? <VisitPath value={{ prefix: visitPrefix(impersonation) }}>{content}</VisitPath> : content;
}
