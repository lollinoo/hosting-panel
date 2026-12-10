"use client";

import { useState, type ReactNode } from "react";
import { Ban, BrickWall, Network, Settings2, Shield } from "lucide-react";
import type { FirewallDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection, SummaryCard } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** Catalog + Drawer view for /admin/firewall. */
export function FirewallCatalog({
  fw,
  loaded,
  explanation,
  applyBase,
  notInForceBanner,
  portsContent,
  blocksContent,
}: {
  fw: FirewallDto;
  loaded: boolean;
  explanation: string;
  applyBase: ReactNode;
  notInForceBanner: ReactNode;
  portsContent: ReactNode;
  blocksContent: ReactNode;
}) {
  const m = useMessages();
  const t = m.admin.firewall;
  const c = m.admin.catalog.firewall;
  const common = m.admin.catalog.common;
  const [drawer, setDrawer] = useState<null | "static" | "ports" | "blocks">(null);

  const openPorts = fw.ports.filter((p) => p.open);
  const baseTone: Tone = fw.baseRules === "current" ? "ok" : fw.baseRules === "disabled" ? "idle" : "warn";
  const baseLabel =
    fw.baseRules === "current" ? c.baseCurrent : fw.baseRules === "disabled" ? c.baseDisabled : c.basePending;

  return (
    <div className="space-y-5">
      {!loaded ? (
        <Alert variant="warning">
          <AlertDescription>{explanation}</AlertDescription>
        </Alert>
      ) : null}

      {notInForceBanner}

      <div className="grid gap-3 sm:grid-cols-3">
        <SummaryCard label={c.statusLabel} action={applyBase}>
          <StatusPill tone={baseTone}>{baseLabel}</StatusPill>
          {loaded ? (
            <p className="mt-1.5 text-caption text-muted">
              {t.base.current} {t.base.currentWhen}
            </p>
          ) : null}
        </SummaryCard>
        <SummaryCard label={c.openPortsLabel}>
          <p className="text-body font-semibold tabular-nums text-foreground">
            {format(c.portsFraction, { open: openPorts.length, total: fw.ports.length })}
          </p>
        </SummaryCard>
        <SummaryCard label={c.blockedIpsLabel}>
          <p className="text-body font-semibold tabular-nums text-foreground">{fw.blocks.length}</p>
        </SummaryCard>
      </div>

      <CatalogSection title={c.sectionTitle} description={c.sectionDesc}>
        <CatalogList>
          <CatalogRow
            icon={<Shield className="size-5" aria-hidden />}
            highlighted={fw.baseRules === "current"}
            title={t.static.title}
            meta={
              <>
                <StatusPill tone={baseTone}>{baseLabel}</StatusPill>
                {fw.staticRules.map((r) => (
                  <Tag key={r.key}>{r.ports.join(", ")}</Tag>
                ))}
              </>
            }
            summary={t.static.why}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("static")}>
                {common.details}
              </Button>
            }
          />

          <CatalogRow
            icon={<Network className="size-5" aria-hidden />}
            highlighted={openPorts.length > 0}
            title={t.portsCard.title}
            meta={
              openPorts.length > 0 ? (
                openPorts.map((p) => <Tag key={p.name}>:{p.port}</Tag>)
              ) : (
                <Tag>{c.noExtraPorts}</Tag>
              )
            }
            summary={t.portsCard.intro}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawer("ports")}>
                <Settings2 className="size-3.5" aria-hidden />
                {c.managePorts}
              </Button>
            }
          />

          <CatalogRow
            icon={<Ban className="size-5" aria-hidden />}
            highlighted={fw.blocks.length > 0}
            title={t.blocks.title}
            meta={<Tag>{format(c.blockedTag, { count: fw.blocks.length })}</Tag>}
            summary={t.blocks.intro}
            actions={
              <Button type="button" onClick={() => setDrawer("blocks")}>
                <BrickWall className="size-3.5" aria-hidden />
                {c.manageBlocks}
              </Button>
            }
          />
        </CatalogList>
      </CatalogSection>

      <Drawer
        open={drawer === "static"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={t.static.title}
        description={c.staticDrawerDesc}
      >
        <div className="space-y-4">
          <ul className="divide-y divide-border-soft rounded-lg border border-border bg-surface-2">
            {fw.staticRules.map((r) => (
              <li key={r.key} className="px-4 py-3 text-body text-foreground">
                {format(t.static[r.key], { ports: r.ports.join(", ") })}
              </li>
            ))}
          </ul>
          <p className="text-caption text-muted">{t.static.why}</p>
        </div>
      </Drawer>

      <Drawer
        open={drawer === "ports"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={t.portsCard.title}
        description={t.portsCard.intro}
      >
        {portsContent}
      </Drawer>

      <Drawer
        open={drawer === "blocks"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={t.blocks.title}
        description={t.blocks.intro}
      >
        {blocksContent}
      </Drawer>
    </div>
  );
}
