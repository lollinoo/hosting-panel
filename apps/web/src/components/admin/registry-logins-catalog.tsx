"use client";

import { useState, type ReactNode } from "react";
import { KeyRound, Settings2, ShieldCheck } from "lucide-react";
import type { RegistryLoginsDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";

/** Catalog + Drawer view for /admin/registry-logins. */
export function RegistryLoginsCatalog({
  initial,
  children,
}: {
  initial: RegistryLoginsDto;
  children: ReactNode;
}) {
  const locale = useLocale();
  const m = useMessages();
  const c = m.admin.catalog.registry;
  const [drawerOpen, setDrawerOpen] = useState(false);

  return (
    <div className="space-y-5">
      <CatalogSection
        title={c.sectionTitle}
        description={c.sectionDesc}
        badge={<Tag>{initial.logins.length}</Tag>}
        actions={
          <Button type="button" onClick={() => setDrawerOpen(true)}>
            <KeyRound className="size-3.5" aria-hidden />
            {c.manageOrAdd}
          </Button>
        }
      >
        {initial.logins.length === 0 ? (
          <div className="p-6">
            <EmptyState title={c.empty} />
          </div>
        ) : (
          <CatalogList>
            {initial.logins.map((login) => (
              <CatalogRow
                key={login.id}
                icon={<ShieldCheck className="size-5" aria-hidden />}
                highlighted
                title={<span className="font-mono">{login.host}</span>}
                meta={
                  <>
                    <Tag>{login.username}</Tag>
                    <StatusPill tone="ok">{c.tokenSaved}</StatusPill>
                  </>
                }
                summary={format(c.updatedAt, {
                  date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(login.updatedAt)),
                })}
                actions={
                  <Button type="button" variant="outline" onClick={() => setDrawerOpen(true)}>
                    <Settings2 className="size-3.5" aria-hidden />
                    {c.editOrTest}
                  </Button>
                }
              />
            ))}
          </CatalogList>
        )}
      </CatalogSection>

      {initial.logins.length === 0 ? (
        <Alert role="note">
          <AlertDescription>{c.note}</AlertDescription>
        </Alert>
      ) : null}

      <Drawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={c.drawerTitle}
        description={c.drawerDesc}
        className="max-w-2xl"
      >
        {children}
      </Drawer>
    </div>
  );
}
