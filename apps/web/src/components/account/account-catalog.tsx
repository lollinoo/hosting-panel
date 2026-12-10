"use client";

import { useState, type ReactNode } from "react";
import { KeyRound, Languages, Settings2, ShieldCheck } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection, SummaryCard } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { StatusPill } from "@/components/ui/status-pill";
import { useLocale, useMessages } from "@/i18n/provider";

/** Catalog + Drawer view for /account (shared by server administrators and customers). */
export function AccountCatalog({
  userEmail,
  isServerAdmin,
  totpEnabled,
  meLoaded,
  passwordPanel,
  totpPanel,
  languagePanel,
}: {
  userEmail: string;
  isServerAdmin: boolean;
  totpEnabled: boolean;
  meLoaded: boolean;
  passwordPanel: ReactNode;
  totpPanel: ReactNode;
  languagePanel: ReactNode;
}) {
  const locale = useLocale();
  const m = useMessages();
  const c = m.account.catalog;
  const [drawer, setDrawer] = useState<null | "password" | "totp" | "language">(null);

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

          <CatalogRow
            icon={<Languages className="size-5" aria-hidden />}
            title={m.account.languageTitle}
            meta={<Tag>{locale === "it" ? "Italiano" : "English"}</Tag>}
            summary={c.languageSummary}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("language")}>
                <Settings2 className="size-3.5" aria-hidden />
                {c.changeLanguage}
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

      <Drawer
        open={drawer === "language"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={m.account.languageTitle}
        description={c.languageDrawerDesc}
      >
        {languagePanel}
      </Drawer>
    </div>
  );
}
