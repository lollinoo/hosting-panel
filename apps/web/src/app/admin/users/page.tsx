import type { ChangeRequestDto } from "@hosting-panel/contracts";
import { ChangeList } from "@/components/account/change-list";
import { LinkTabs } from "@/components/ui/tabs";
import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchPendingChangeCount, fetchServerAdminUsers, serverGet } from "@/lib/server-api";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";
import { UsersTable } from "@/components/admin/users-table";
import { CreateCustomerDialog } from "@/components/admin/create-customer-dialog";
import { CreateAdministratorDialog } from "@/components/admin/create-administrator-dialog";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.users.title);

export default async function AdminUsersPage({ searchParams }: { searchParams?: Promise<{ tab?: string | string[] }> } = {}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const tab = (await searchParams)?.tab;
  const queue = tab === "requests";
  const all = !queue && tab !== "history";
  const [m, users, changes, count] = await Promise.all([
    getRequestLocale().then(getMessages),
    all ? fetchServerAdminUsers() : null,
    all ? null : serverGet<ChangeRequestDto[]>("v1/admin/change-requests"),
    all ? fetchPendingChangeCount() : undefined,
  ]);
  const t = m.admin.users;
  const r = m.account.requests;
  if (all && users === null) return <PageLoadError title={t.title} m={m} />;
  const hasCustomer = users?.some((u) => u.role === "customer" && u.organizationId !== null);
  const requests = changes?.ok ? changes.data.filter((item) => item.status !== "verifying") : null;
  const pending = requests?.filter((item) => item.status === "pending").length ?? count;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={all &&
          <>
            <CreateAdministratorDialog csrfToken={session.csrfToken} />
            {!hasCustomer && <CreateCustomerDialog csrfToken={session.csrfToken} />}
          </>
        }
      />
      <LinkTabs label={t.title} items={[
        { href: "/admin/users", label: r.all, current: all },
        { href: "/admin/users?tab=requests", label: pending === undefined ? r.pending : `${r.pending} (${pending})`, current: queue },
        { href: "/admin/users?tab=history", label: r.history, current: tab === "history" },
      ]} />
      {users ? (
        <Panel title={t.listTitle}>
          <UsersTable users={users} csrfToken={session.csrfToken} currentUserId={session.user.id} />
        </Panel>
      ) : (
        <Panel title={queue ? r.pending : r.history} description={queue ? undefined : r.retention}>
          {requests ? (
            <ChangeList admin queue={queue} csrfToken={session.csrfToken}
              requests={requests.filter((item) => (item.status === "pending") === queue)} />
          ) : <p role="alert" className="p-5 text-body text-down">{r.unavailable}</p>}
        </Panel>
      )}
    </div>
  );
}
