import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerMe } from "@/lib/server-api";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { AccountLanguagePanel } from "@/components/account/language-panel";
import { AccountPasswordPanel } from "@/components/account/password-form";
import { TotpCard } from "@/components/account/totp-card";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.account.title);

/**
 * The account page: its content only. The frame is the shared layout of the customer's pages (`../layout.tsx`), the
 * administrator's or the customer's by the person, and it answers for this page's own failed read of /v1/me.
 */
export default async function AccountPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.mustChangePassword) redirect("/account/change-password");

  const me = await fetchServerMe();
  const m = getMessages(await getRequestLocale());

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title={m.account.title} subtitle={m.account.subtitle} />
      <AccountPasswordPanel csrfToken={session.csrfToken} />
      {/* No 2FA controls without knowing its real state (a dead session already redirected to login). */}
      {me ? (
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
      )}
      <AccountLanguagePanel csrfToken={session.csrfToken} />
    </div>
  );
}
