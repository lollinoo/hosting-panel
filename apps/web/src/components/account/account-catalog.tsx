"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { MeMembershipDto, PendingEmailChangeDto } from "@hosting-panel/contracts";
import { DetailsForm, RenameDrawer } from "./details-form";
import { EmailChange } from "./email-change";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Building2, KeyRound, Mail, Settings2, ShieldCheck, UserRound } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection, SummaryCard } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { StatusPill } from "@/components/ui/status-pill";
import { useLocale, useMessages } from "@/i18n/provider";

/** Catalog + Drawer view for /account (shared by server administrators and customers). */
export function AccountCatalog({
  csrfToken,
  userEmail,
  userName,
  companies,
  pending,
  isServerAdmin,
  totpEnabled,
  meLoaded,
  passwordPanel,
  totpPanel,
  languagePanel,
}: {
  csrfToken: string;
  userEmail: string;
  userName: string;
  companies: MeMembershipDto[];
  pending: PendingEmailChangeDto | null | undefined;
  isServerAdmin: boolean;
  totpEnabled: boolean;
  meLoaded: boolean;
  passwordPanel: ReactNode;
  totpPanel: ReactNode;
  languagePanel: ReactNode;
}) {
  const router = useRouter();
  const locale = useLocale();
  const m = useMessages();
  const c = m.account.catalog;
  const t = m.account.details;
  const [drawer, setDrawer] = useState<null | "password" | "totp" | "profile" | "email" | MeMembershipDto>(null);

  // A mailbox link can finish the request in a different tab.
  useEffect(() => {
    if (!pending) return;
    const refresh = () => router.refresh();
    const remaining = Date.parse(pending.expiresAt) - Date.now();
    const timer = remaining > 0 ? setTimeout(refresh, remaining + 1000) : undefined;
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      clearTimeout(timer);
    };
  }, [pending, router]);

  return (
    <div className="space-y-5">
      {!meLoaded ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.account.loadError}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <SummaryCard label={c.accountLabel}>
          <p className="truncate text-body font-semibold text-foreground">{userEmail}</p>
        </SummaryCard>
        <SummaryCard label={c.securityLabel}>
          <StatusPill tone={!meLoaded ? "warn" : totpEnabled ? "ok" : "idle"}>
            {!meLoaded ? c.unknown : totpEnabled ? c.totpActive : c.totpInactive}
          </StatusPill>
        </SummaryCard>
        <SummaryCard label={c.roleAndLangLabel}>
          <div className="flex flex-wrap items-center gap-2">
            <Tag>{isServerAdmin ? c.roleAdmin : c.roleCustomer}</Tag>
            <Tag>{locale === "it" ? "Italiano" : "English"}</Tag>
          </div>
        </SummaryCard>
      </div>

      <CatalogSection title={c.sectionTitle} description={c.sectionDesc}>
        <CatalogList>
          <CatalogRow
            icon={<UserRound className="size-5" aria-hidden />}
            title={t.profile}
            summary={<span className="wrap-anywhere">{userName}</span>}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("profile")}>
                <ACTION_ICON.edit aria-hidden />
                {t.edit}
              </Button>
            }
          />
          <CatalogRow
            icon={<Mail className="size-5" aria-hidden />}
            title={t.email}
            meta={pending && <StatusPill tone="warn">{pending.needsApproval ? t.approval : t.pending}</StatusPill>}
            summary={pending === undefined
              ? <span role="alert" className="text-down">{t.loadError}</span>
              : <span className="wrap-anywhere">{userEmail}</span>}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("email")} disabled={!meLoaded || pending === undefined}>
                <ACTION_ICON.edit aria-hidden />
                {pending ? t.review : t.change}
              </Button>
            }
          />
          {companies.map((company) => (
            <CatalogRow
              key={company.organizationId}
              icon={<Building2 className="size-5" aria-hidden />}
              title={t.company}
              summary={<span className="wrap-anywhere">{company.organizationName}</span>}
              actions={
                <Button type="button" variant="outline" onClick={() => setDrawer(company)} aria-label={`${t.rename} · ${company.organizationName}`}>
                  <ACTION_ICON.rename aria-hidden />
                  {t.rename}
                </Button>
              }
            />
          ))}
          <CatalogRow
            icon={<KeyRound className="size-5" aria-hidden />}
            highlighted
            title={m.account.passwordTitle}
            summary={c.passwordSummary}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("password")}>
                <Settings2 className="size-3.5" aria-hidden />
                {c.changePassword}
              </Button>
            }
          />

          <CatalogRow
            icon={<ShieldCheck className="size-5" aria-hidden />}
            highlighted={totpEnabled}
            title={m.account.totpTitle}
            meta={
              <StatusPill tone={!meLoaded ? "warn" : totpEnabled ? "ok" : "idle"}>
                {!meLoaded ? c.totpUnavailable : totpEnabled ? c.totpActive : c.totpInactive}
              </StatusPill>
            }
            summary={totpEnabled ? c.totpActiveSummary : c.totpInactiveSummary}
            actions={
              <Button
                type="button"
                variant={totpEnabled ? "outline" : "default"}
                onClick={() => setDrawer("totp")}
              >
                <Settings2 className="size-3.5" aria-hidden />
                {totpEnabled ? c.manageTotp : c.enableTotp}
              </Button>
            }
          />
        </CatalogList>
      </CatalogSection>

      <Drawer
        open={drawer === "password"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={m.account.passwordTitle}
        description={c.passwordDrawerDesc}
      >
        {passwordPanel}
      </Drawer>

      <Drawer
        open={drawer === "totp"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={m.account.totpTitle}
        description={c.totpDrawerDesc}
      >
        {totpPanel}
      </Drawer>

      <Drawer open={drawer === "profile"} onOpenChange={(open) => !open && setDrawer(null)} title={t.profile}>
        <div className="space-y-5">
          <DetailsForm name={userName} isAdmin={isServerAdmin} csrfToken={csrfToken} />
          {languagePanel}
        </div>
      </Drawer>
      <Drawer open={drawer === "email"} onOpenChange={(open) => !open && setDrawer(null)}
        title={t.change} description={<span className="wrap-anywhere">{userEmail}</span>}
      >
        {meLoaded && pending !== undefined
          ? <EmailChange csrfToken={csrfToken} pending={pending} totpEnabled={totpEnabled} />
          : <p role="alert" className="text-body text-down">{t.loadError}</p>}
      </Drawer>
      {drawer && typeof drawer === "object" && (
        <RenameDrawer orgId={drawer.organizationId} name={drawer.organizationName} isAdmin={false}
          csrfToken={csrfToken} onClose={() => setDrawer(null)} />
      )}
    </div>
  );
}
