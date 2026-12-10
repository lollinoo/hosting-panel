"use client";

import { useState, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SummaryCard } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { useMessages } from "@/i18n/provider";

/** Catalog + Drawer view for /admin/sites (Applications & Sites). */
export function SitesCatalog({
  sitesCount,
  stacksCount,
  customersCount,
  alertsBanner,
  limitsContent,
  listPanel,
}: {
  sitesCount: number;
  stacksCount: number;
  customersCount: number;
  alertsBanner: ReactNode;
  limitsContent: ReactNode;
  listPanel: ReactNode;
}) {
  const m = useMessages();
  const c = m.admin.catalog.sites;
  const common = m.admin.catalog.common;
  const [limitsDrawer, setLimitsDrawer] = useState(false);

  return (
    <div className="space-y-5">
      {alertsBanner}

      <div className="grid gap-3 sm:grid-cols-3">
        <SummaryCard label={c.appsAndSitesLabel}>
          <p className="text-title font-semibold tabular-nums text-foreground">{sitesCount + stacksCount}</p>
        </SummaryCard>
        <SummaryCard label={c.activeCustomersLabel}>
          <p className="text-title font-semibold tabular-nums text-foreground">{customersCount}</p>
        </SummaryCard>
        <SummaryCard
          label={c.limitsLabel}
          action={
            <Button type="button" variant="outline" size="sm" onClick={() => setLimitsDrawer(true)}>
              <SlidersHorizontal className="size-3.5" aria-hidden />
              {common.manage}
            </Button>
          }
        >
          <p className="text-caption text-muted">{c.limitsSub}</p>
        </SummaryCard>
      </div>

      {listPanel}

      <Drawer
        open={limitsDrawer}
        onOpenChange={setLimitsDrawer}
        title={c.limitsLabel}
        description={c.limitsDrawerDesc}
        className="max-w-2xl"
      >
        {limitsContent}
      </Drawer>
    </div>
  );
}
