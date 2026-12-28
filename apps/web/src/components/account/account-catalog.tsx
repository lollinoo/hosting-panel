"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { COMPANY_NAME_FIELD, type ChangeRequestDto, type MeMembershipDto, type PendingEmailChangeDto } from "@hosting-panel/contracts";
import { ChangeList } from "./change-list";
import { changeLabel, RequestDetails, RequestForm } from "./change-request";
import { DetailsForm, RenameDrawer } from "./details-form";
import { EmailChange } from "./email-change";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Building2, KeyRound, Languages, Mail, Settings2, ShieldCheck, UserRound } from "lucide-react";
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
  requests,
  isServerAdmin,
  standaloneOperator = false,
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
  requests?: ChangeRequestDto[];
  pending: PendingEmailChangeDto | null | undefined;
  isServerAdmin: boolean;
  standaloneOperator?: boolean;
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
  const r = m.account.requests;
  const [drawer, setDrawer] = useState<null | "password" | "totp" | "profile" | "language" | "email" | MeMembershipDto>(null);

  const direct = isServerAdmin || standaloneOperator;
  const openRequests = requests?.filter((item) => item.status === "verifying" || item.status === "pending") ?? [];
  const nameRequest = openRequests.find((item) => item.field === "name");
  const emailRequest = openRequests.find((item) => item.field === "email");
  const company = drawer && typeof drawer === "object" ? companies.find((item) => item.organizationId === drawer.organizationId) : null;
  const field = drawer === "profile" ? "name" : drawer === "email" ? "email" : company ? COMPANY_NAME_FIELD : null;
  const current = company?.organizationName ?? (field === "email" ? userEmail : userName);
  const active = openRequests.find((item) => item.field === field && (!company || item.organizationId === company.organizationId));
  const disabled = !meLoaded || (!direct && !requests);
  const deadline = Math.min(...openRequests.map((item) => item.expiresAt ? Date.parse(item.expiresAt) : Infinity),
    pending ? Date.parse(pending.expiresAt) : Infinity);
  const close = () => setDrawer(null);

  // A mailbox link or an administrator can finish the request in a different tab.
  useEffect(() => {
    if (!pending && !requests) return;
    const refresh = () => router.refresh();
    const remaining = deadline - Date.now();
    const timer = Number.isFinite(remaining) && remaining > 0 ? setTimeout(refresh, remaining + 1000) : undefined;
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      clearTimeout(timer);
    };
  }, [pending, requests, deadline, router]);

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
            <Tag>{direct ? c.roleAdmin : c.roleCustomer}</Tag>
            <Tag>{locale === "it" ? "Italiano" : "English"}</Tag>
          </div>
        </SummaryCard>
      </div>

      <CatalogSection title={c.sectionTitle} description={c.sectionDesc}>
        <CatalogList>
          <CatalogRow
            icon={<UserRound className="size-5" aria-hidden />}
            title={t.profile}
            meta={nameRequest && <StatusPill tone="warn">{r.status[nameRequest.status]}</StatusPill>}
            summary={<span className="wrap-anywhere">{userName}</span>}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("profile")} disabled={disabled}>
                <ACTION_ICON.edit aria-hidden />
                {direct ? t.edit : nameRequest ? t.review : r.request}
              </Button>
            }
          />
          <CatalogRow
            icon={<Mail className="size-5" aria-hidden />}
            title={t.email}
            meta={emailRequest ? <StatusPill tone="warn">{r.status[emailRequest.status]}</StatusPill> : pending && <StatusPill tone="warn">{pending.needsApproval ? t.approval : t.pending}</StatusPill>}
            summary={pending === undefined
              ? <span role="alert" className="text-down">{t.loadError}</span>
              : <span className="wrap-anywhere">{userEmail}</span>}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("email")} disabled={disabled || (pending === undefined && !emailRequest)}>
                <ACTION_ICON.edit aria-hidden />
                {pending || emailRequest ? t.review : direct ? t.change : r.request}
              </Button>
            }
          />
          {companies.map((company) => {
            const rename = openRequests.find((item) => item.field === COMPANY_NAME_FIELD && item.organizationId === company.organizationId);
            const action = isServerAdmin ? t.rename : rename ? t.review : r.request;
            return (
              <CatalogRow
                key={company.organizationId}
                icon={<Building2 className="size-5" aria-hidden />}
                title={t.company}
                meta={rename && <StatusPill tone="warn">{r.status[rename.status]}</StatusPill>}
                summary={<span className="wrap-anywhere">{company.organizationName}</span>}
                actions={
                  <Button type="button" variant="outline" onClick={() => setDrawer(company)} disabled={disabled} aria-label={`${action} · ${company.organizationName}`}>
                    <ACTION_ICON.rename aria-hidden />
                    {action}
                  </Button>
                }
              />
            );
          })}
          <CatalogRow
            icon={<Languages className="size-5" aria-hidden />}
            title={m.account.languageTitle}
            summary={locale === "it" ? m.common.italian : m.common.english}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("language")}>
                <ACTION_ICON.edit aria-hidden />
                {m.account.languageLabel}
              </Button>
            }
          />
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

      {!direct && (
        <CatalogSection title={r.mine} description={r.retention}>
          {requests
            ? <ChangeList requests={requests} pending={pending} csrfToken={csrfToken} />
            : <p role="alert" className="p-5 text-body text-down">{r.unavailable}</p>}
        </CatalogSection>
      )}

      <Drawer open={drawer === "language"} onOpenChange={(open) => !open && close()} title={m.account.languageTitle}>
        {languagePanel}
      </Drawer>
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

      {!direct && field && (
        <Drawer open onOpenChange={(open) => !open && close()} title={changeLabel(m, field)}
          description={<span className="wrap-anywhere">{active ? r.status[active.status] : current}</span>}>
          {active ? (
            <RequestDetails key={active.id} request={active} pending={pending} admin={false} csrfToken={csrfToken} onDone={close} />
          ) : disabled ? (
            <p role="alert" className="text-body text-down">{r.unavailable}</p>
          ) : (
            <RequestForm key={current} field={field} current={current} organizationId={company?.organizationId}
              csrfToken={csrfToken} totpEnabled={totpEnabled} onDone={close} />
          )}
        </Drawer>
      )}
      <Drawer open={direct && drawer === "profile"} onOpenChange={(open) => !open && close()} title={t.profile}>
        {direct && <DetailsForm name={userName} isAdmin csrfToken={csrfToken} />}
      </Drawer>
      <Drawer open={direct && drawer === "email"} onOpenChange={(open) => !open && setDrawer(null)}
        title={t.change} description={<span className="wrap-anywhere">{userEmail}</span>}
      >
        {direct && meLoaded && pending !== undefined
          ? <EmailChange csrfToken={csrfToken} pending={pending} totpEnabled={totpEnabled} />
          : <p role="alert" className="text-body text-down">{t.loadError}</p>}
      </Drawer>
      {isServerAdmin && company && (
        <RenameDrawer orgId={company.organizationId} name={company.organizationName} isAdmin
          csrfToken={csrfToken} onClose={() => setDrawer(null)} />
      )}
    </div>
  );
}
