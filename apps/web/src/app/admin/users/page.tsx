import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminUsers } from "@/lib/server-api";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";
import { UsersTable } from "@/components/admin/users-table";
import { CreateCustomerDialog } from "@/components/admin/create-customer-dialog";
import { CreateAdministratorDialog } from "@/components/admin/create-administrator-dialog";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.users.title);

export default async function AdminUsersPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, users] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminUsers()]);
  const t = m.admin.users;
  // A failed read is not "no user": "Create customer" is offered only for a list that was read and has no customer.
  if (users === null) return <PageLoadError title={t.title} m={m} />;
  // A removed customer leaves its people listed as disabled customers: the one that counts belongs to a live customer.
  const hasCustomer = users.some((u) => u.role === "customer" && u.organizationId !== null);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <>
            <CreateAdministratorDialog csrfToken={session.csrfToken} />
            {!hasCustomer && <CreateCustomerDialog csrfToken={session.csrfToken} />}
          </>
        }
      />
      <Panel title={t.listTitle}>
        <UsersTable users={users} csrfToken={session.csrfToken} currentUserId={session.user.id} />
      </Panel>
    </div>
  );
}
