"use client";

import { useState, type ReactNode } from "react";
import type { UpdatesDto } from "@hosting-panel/contracts";
import { Boxes, Globe, Package, RefreshCw, ScrollText, Server, Settings2 } from "lucide-react";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection, SummaryCard } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** Catalog + Drawer view for /admin/updates. */
export function UpdatesCatalog({
  panelInstalled,
  panelCheck,
  checkedAt,
  panelLastResultText,
  componentsBehind,
  componentsTotal,
  sitesBehind,
  osTotal,
  osSecurity,
  osRebootRequired,
  panelActions,
  panelLogsContent,
  componentsContent,
  sitesContent,
  packagesContent,
}: {
  panelInstalled: string;
  panelCheck: UpdatesDto["panel"]["check"];
  checkedAt: string | null;
  panelLastResultText?: string | null;
  componentsBehind: number;
  componentsTotal: number;
  sitesBehind: number;
  osTotal: number;
  osSecurity: number;
  osRebootRequired: boolean;
  panelActions: ReactNode;
  panelLogsContent: ReactNode;
  componentsContent: ReactNode;
  sitesContent: ReactNode;
  packagesContent: ReactNode;
}) {
  const m = useMessages();
  const c = m.admin.catalog.updates;
  const common = m.admin.catalog.common;
  const [drawer, setDrawer] = useState<null | "logs" | "components" | "sites" | "packages">(null);

  const hasCompBehind = componentsBehind > 0;
  const hasSitesBehind = sitesBehind > 0;
  const hasOsSecurity = osSecurity > 0;
  const hasOsTotal = osTotal > 0;

  const panel = m.admin.updates.panel;
  const panelStatus = {
    never_checked: null,
    newer: <StatusPill tone="warn">{format(c.newVersionTag, { version: panelCheck.latestVersion ?? panel.noValue })}</StatusPill>,
    up_to_date: <StatusPill tone="ok">{c.panelUpToDate}</StatusPill>,
    failed: <StatusPill tone="warn">{c.checkUnavailable}</StatusPill>,
    no_release: <StatusPill tone="warn">{c.checkUnavailable}</StatusPill>,
  }[panelCheck.state];
  const compTone: Tone = hasCompBehind ? "warn" : "ok";
  const sitesTone: Tone = hasSitesBehind ? "warn" : "ok";
  const osTone: Tone = hasOsSecurity || osRebootRequired ? "warn" : hasOsTotal ? "idle" : "ok";

  const compSummaryText = hasCompBehind ? format(c.behindCount, { count: componentsBehind }) : c.upToDate;
  const osSummaryText = hasOsSecurity ? `${osTotal} ${format(c.securityShort, { count: osSecurity })}` : String(osTotal);
  const compRowPillText = hasCompBehind
    ? format(c.componentsBehindOfTotal, { behind: componentsBehind, total: componentsTotal })
    : format(c.componentsUpToDateTotal, { total: componentsTotal });
  const sitesRowPillText = hasSitesBehind ? format(c.behindCount, { count: sitesBehind }) : c.allUpToDate;
  const osRowPillText = hasOsSecurity
    ? format(c.osSecurityCount, { count: osSecurity })
    : hasOsTotal
      ? format(c.osAvailableCount, { count: osTotal })
      : c.panelUpToDate;

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-4">
        <SummaryCard label={c.panelLabel}>
          <p className="font-mono text-body font-semibold text-foreground">{panelInstalled}</p>
        </SummaryCard>
        <SummaryCard label={c.componentsLabel}>
          <StatusPill tone={compTone}>{compSummaryText}</StatusPill>
        </SummaryCard>
        <SummaryCard label={c.sitesBehindLabel}>
          <p className="text-body font-semibold tabular-nums text-foreground">{sitesBehind}</p>
        </SummaryCard>
        <SummaryCard label={c.osPackagesLabel}>
          <p className="text-body font-semibold tabular-nums text-foreground">{osSummaryText}</p>
        </SummaryCard>
      </div>

      <CatalogSection title={c.sectionTitle} description={c.sectionDesc}>
        <CatalogList>
          <CatalogRow
            icon={<RefreshCw className="size-5" aria-hidden />}
            highlighted
            title={c.panelRowTitle}
            meta={
              <>
                <Tag>{panelInstalled}</Tag>
                {panelStatus}
              </>
            }
            summary={
              <div className="space-y-0.5">
                <div role="status" aria-atomic="true">
                  <p>{panel.states[panelCheck.state]}</p>
                  {checkedAt && <p>{panel.factChecked} <time dateTime={panelCheck.checkedAt ?? undefined}>{checkedAt}</time></p>}
                </div>
                {panelLastResultText ? <p className="text-foreground">{panelLastResultText}</p> : null}
              </div>
            }
            actions={
              <div className="flex flex-wrap items-center gap-2">
                {panelActions}
                <Button type="button" variant="outline" onClick={() => setDrawer("logs")}>
                  <ScrollText className="size-3.5" aria-hidden />
                  {c.logsAction}
                </Button>
              </div>
            }
          />

          <CatalogRow
            icon={<Boxes className="size-5" aria-hidden />}
            highlighted={hasCompBehind}
            title={c.componentsRowTitle}
            meta={<StatusPill tone={compTone}>{compRowPillText}</StatusPill>}
            summary={c.componentsRowSummary}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("components")}>
                <Settings2 className="size-3.5" aria-hidden />
                {common.openList}
              </Button>
            }
          />

          <CatalogRow
            icon={<Globe className="size-5" aria-hidden />}
            highlighted={hasSitesBehind}
            title={c.sitesRowTitle}
            meta={<StatusPill tone={sitesTone}>{sitesRowPillText}</StatusPill>}
            summary={c.sitesRowSummary}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("sites")}>
                <Settings2 className="size-3.5" aria-hidden />
                {c.manageSites}
              </Button>
            }
          />

          <CatalogRow
            icon={<Package className="size-5" aria-hidden />}
            highlighted={hasOsSecurity || osRebootRequired}
            title={c.osRowTitle}
            meta={
              <>
                <StatusPill tone={osTone}>{osRowPillText}</StatusPill>
                {osRebootRequired ? <StatusPill tone="warn">{c.rebootRequired}</StatusPill> : null}
              </>
            }
            summary={c.osRowSummary}
            actions={
              <Button
                type="button"
                variant={hasOsSecurity ? "default" : "outline"}
                onClick={() => setDrawer("packages")}
              >
                <Server className="size-3.5" aria-hidden />
                {c.managePackages}
              </Button>
            }
          />
        </CatalogList>
      </CatalogSection>

      <Drawer
        open={drawer === "logs"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={c.logsDrawerTitle}
        description={c.logsDrawerDesc}
        className="max-w-2xl"
      >
        {panelLogsContent}
      </Drawer>

      <Drawer
        open={drawer === "components"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={c.componentsDrawerTitle}
        description={c.componentsDrawerDesc}
        className="max-w-2xl"
      >
        {componentsContent}
      </Drawer>

      <Drawer
        open={drawer === "sites"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={c.sitesDrawerTitle}
        description={c.sitesDrawerDesc}
        className="max-w-2xl"
      >
        {sitesContent}
      </Drawer>

      <Drawer
        open={drawer === "packages"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={c.packagesDrawerTitle}
        description={c.packagesDrawerDesc}
        className="max-w-2xl"
      >
        {packagesContent}
      </Drawer>
    </div>
  );
}
