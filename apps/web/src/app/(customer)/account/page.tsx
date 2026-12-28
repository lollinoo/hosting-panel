import { CloudConnections } from "@/components/cloud-connections";
import { COMPANY_NAME_FIELD, PLATFORM_OPS_ORG_ID, type ChangeRequestDto, type PendingEmailChangeDto } from "@hosting-panel/contracts";
import { redirect } from "next/navigation";
import { AccountCatalog } from "@/components/account/account-catalog";
import { AccountLanguagePanel } from "@/components/account/language-panel";
import { AccountPasswordPanel } from "@/components/account/password-form";
import { TotpCard } from "@/components/account/totp-card";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerMe, serverGet } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.account.title);

/**
 * The account page: its content only. The frame is the shared layout of the customer's pages (`../layout.tsx`), the
 * administrator's or the customer's by the person, and it answers for this page's own failed read of /v1/me.
 */
export default async function AccountPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.impersonation) redirect("/admin/users");
  if (session.user.mustChangePassword) redirect("/account/change-password");

  const [me, change, requests, m] = await Promise.all([
    fetchServerMe(),
    serverGet<PendingEmailChangeDto | null>("v1/me/email-change"),
    session.user.isServerAdmin ? null : serverGet<ChangeRequestDto[]>("v1/me/change-requests"),
    getRequestLocale().then(getMessages),
  ]);

  const passwordPanel = <AccountPasswordPanel csrfToken={session.csrfToken} />;
  const totpPanel = me ? (
    <TotpCard
      csrfToken={session.csrfToken}
      enabled={me.user.totpEnabled}
      canDisable={!session.user.isServerAdmin}
    />
  ) : (
    <Panel title={m.account.totpTitle}>
      <p role="alert" className="p-5 text-body text-muted">
        {m.account.loadError}
      </p>
    </Panel>
  );
  const languagePanel = <AccountLanguagePanel csrfToken={session.csrfToken} />;

  return (
    <div className="space-y-6">
      <PageHeader title={m.account.title} subtitle={m.account.subtitle} />
      {!session.impersonation && session.activeOrgId && <CloudConnections csrfToken={session.csrfToken} orgId={session.activeOrgId} />}
      <AccountCatalog
        csrfToken={session.csrfToken}
        userEmail={me?.user.email ?? session.user.email}
        userName={me?.user.name ?? session.user.name}
        pending={change.ok ? change.data : undefined}
        requests={requests?.ok ? requests.data.filter((request) =>
          request.field !== COMPANY_NAME_FIELD || request.organizationId === session.activeOrgId,
        ) : undefined}
        companies={me?.memberships.filter((member) =>
          (session.user.isServerAdmin || member.organizationId === session.activeOrgId) && member.role === "customer_owner" && member.organizationStatus === "active" && member.organizationId !== PLATFORM_OPS_ORG_ID,
        ) ?? []}
        isServerAdmin={session.user.isServerAdmin}
        standaloneOperator={me?.globalRoles?.includes("hosting_admin") && !me.memberships.length}
        totpEnabled={me?.user.totpEnabled ?? false}
        meLoaded={me !== null}
        passwordPanel={passwordPanel}
        totpPanel={totpPanel}
        languagePanel={languagePanel}
      />
    </div>
  );
}
