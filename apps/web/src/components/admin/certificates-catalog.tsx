"use client";

import { useState, type ReactNode } from "react";
import { Globe, Settings2 } from "lucide-react";
import type { DnsProviderSettingsDto } from "@hosting-panel/contracts";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** Catalog + Drawer DNS-01 automation row for /admin/certificates. */
export function CertificatesCatalog({
  dnsSettings,
  children,
}: {
  dnsSettings: DnsProviderSettingsDto | null;
  children: ReactNode;
}) {
  const m = useMessages();
  const c = m.admin.catalog.certificates;
  const common = m.admin.catalog.common;
  const [dnsDrawer, setDnsDrawer] = useState(false);

  const dnsConfigured = Boolean(dnsSettings?.provider);
  const dnsTone: Tone = !dnsSettings
    ? "warn"
    : !dnsSettings.provider
      ? "idle"
      : dnsSettings.applied
        ? "ok"
        : "busy";
  const dnsLabel = !dnsSettings
    ? c.dnsUnreadable
    : !dnsSettings.provider
      ? common.notConfigured
      : dnsSettings.applied
        ? common.active
        : c.dnsApplying;

  return (
    <>
      <CatalogSection title={c.dnsSectionTitle} description={c.dnsSectionDesc}>
        <CatalogList>
          <CatalogRow
            icon={<Globe className="size-5" aria-hidden />}
            highlighted={dnsConfigured}
            title={
              dnsSettings?.provider
                ? format(c.dnsProviderName, { provider: dnsSettings.provider })
                : c.dnsUnconfigured
            }
            meta={
              <>
                <StatusPill tone={dnsTone}>{dnsLabel}</StatusPill>
                {dnsSettings?.fieldsSet?.length ? (
                  <Tag>{format(c.dnsFieldsSaved, { count: dnsSettings.fieldsSet.length })}</Tag>
                ) : null}
              </>
            }
            summary={dnsConfigured ? c.dnsConfiguredSummary : c.dnsUnconfiguredSummary}
            actions={
              <Button
                type="button"
                variant={dnsConfigured ? "outline" : "default"}
                onClick={() => setDnsDrawer(true)}
              >
                <Settings2 className="size-3.5" aria-hidden />
                {dnsConfigured ? c.editDns : c.configureDns}
              </Button>
            }
          />
        </CatalogList>
      </CatalogSection>

      <Drawer
        open={dnsDrawer}
        onOpenChange={setDnsDrawer}
        title={m.admin.certificates.title}
        description={c.dnsDrawerDesc}
      >
        {children}
      </Drawer>
    </>
  );
}
