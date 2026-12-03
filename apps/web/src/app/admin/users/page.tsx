import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminUsers } from "@/lib/server-api";
import { LoadError } from "@/components/shared/load-error";
import { Card, CardContent } from "@/components/ui/card";
import { UsersTable } from "@/components/admin/users-table";
import { CreateCustomerDialog } from "@/components/admin/create-customer-dialog";
import { CreateAdministratorDialog } from "@/components/admin/create-administrator-dialog";

export const dynamic = "force-dynamic";

export default async function AdminUsersPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, users] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminUsers()]);
  const t = m.admin.users;
  // A failed read is not "no user": "Create customer" is offered only for a list that was read and has no customer.
  if (users === null) return <LoadError m={m} />;
  // A removed customer leaves its people listed as disabled customers: the one that counts belongs to a live customer.
  const hasCustomer = users.some((u) => u.role === "customer" && u.organizationId !== null);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t.title}</h1>
          <p className="text-sm text-muted-foreground mt-1">{t.subtitle}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <CreateAdministratorDialog csrfToken={session.csrfToken} />
          {!hasCustomer && <CreateCustomerDialog csrfToken={session.csrfToken} />}
        </div>
      </div>
      <Card>
        <CardContent className="pt-6">
          <UsersTable users={users} csrfToken={session.csrfToken} currentUserId={session.user.id} />
        </CardContent>
      </Card>
    </div>
  );
}
