import { redirect } from "next/navigation";
import { getServerSession } from "@/lib/server-session";
import { fetchServerMe } from "@/lib/server-api";
import { getServerAddress } from "@/lib/server-address";
import { AdminBreadcrumb, AdminSwitcher } from "@/components/layout/admin-shell";
import { AppShell, Sidebar } from "@/components/layout/app-shell";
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
  const [me, address] = await Promise.all([fetchServerMe(), getServerAddress()]);
  const applicationTemplatesAvailable = me?.platformCapabilities?.applicationTemplatesAvailable === true;

  return (
    <AppShell
      sidebar={
        <Sidebar
          switcher={<AdminSwitcher serverAddress={address} />}
          footer={<SidebarFooter who="admin" name={session.user.name} email={session.user.email} csrfToken={session.csrfToken} />}
        >
          <SidebarNav applicationTemplatesAvailable={applicationTemplatesAvailable} />
        </Sidebar>
      }
      breadcrumb={<AdminBreadcrumb applicationTemplatesAvailable={applicationTemplatesAvailable} />}
    >
      <AlertLine />
      {children}
    </AppShell>
  );
}
