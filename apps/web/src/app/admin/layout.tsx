import { redirect } from "next/navigation";
import { getServerSession } from "@/lib/server-session";
import { fetchPendingChangeCount, fetchServerAdminAppStacks, fetchServerMe } from "@/lib/server-api";
import { getServerAddress } from "@/lib/server-address";
import { AdminBreadcrumb, AdminSwitcher } from "@/components/layout/admin-shell";
import { AdminSearchProvider } from "@/components/layout/admin-search";
import { AppShell, Sidebar } from "@/components/layout/app-shell";
import { adminAppStackItems, type SearchRecords } from "@/components/layout/search-index";
import { SearchTrigger } from "@/components/layout/search";
import { SidebarFooter } from "@/components/layout/sidebar-footer";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { AlertLine } from "@/components/admin/alert-line";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (!session.user.isServerAdmin) redirect("/");
  if (session.user.mustChangePassword) redirect("/account/change-password");
  // A revoked/expired API session redirects to login instead of rendering empty tables.
  const [me, address, pendingChanges] = await Promise.all([fetchServerMe(), getServerAddress(), fetchPendingChangeCount()]);
  const applicationTemplatesAvailable = me?.platformCapabilities?.applicationTemplatesAvailable === true;
  const stacksOn = me?.platformCapabilities?.applicationStacksAvailable === true;
  // The applications of every customer, for the search. Started here but not awaited: nothing waits for it until the
  // search is opened, and a failed read leaves the applications out of the search, not out of the page.
  const appStacks: Promise<SearchRecords> = stacksOn
    ? fetchServerAdminAppStacks().then(adminAppStackItems, () => ({ items: [], failed: true }))
    : Promise.resolve({ items: [], failed: false });

  return (
    <AdminSearchProvider applicationTemplatesAvailable={applicationTemplatesAvailable} appStacks={appStacks}>
      <AppShell
        sidebar={
          <Sidebar
            switcher={<AdminSwitcher serverAddress={address} />}
            search={<SearchTrigger />}
            footer={<SidebarFooter who="admin" name={me?.user?.name ?? session.user.name} email={session.user.email} csrfToken={session.csrfToken} />}
          >
            <SidebarNav applicationTemplatesAvailable={applicationTemplatesAvailable} pendingChanges={pendingChanges} />
          </Sidebar>
        }
        breadcrumb={<AdminBreadcrumb applicationTemplatesAvailable={applicationTemplatesAvailable} />}
        search={<SearchTrigger variant="compact" className="lg:hidden" />}
      >
        <AlertLine />
        {children}
      </AppShell>
    </AdminSearchProvider>
  );
}
