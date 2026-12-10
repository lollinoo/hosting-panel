"use client";

import { useState, type ReactNode } from "react";
import { Palette, Settings2 } from "lucide-react";
import type { BrandingDto } from "@hosting-panel/contracts";
import { BrandingPreview } from "@/components/admin/branding-preview";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { brandMark } from "@/lib/initials";

/** Catalog + Drawer view for /admin/branding. */
export function BrandingCatalog({
  initial,
  brandingForm,
}: {
  initial: BrandingDto;
  brandingForm: ReactNode;
}) {
  const m = useMessages();
  const t = m.admin.branding;
  const c = m.admin.catalog.branding;
  const [drawerOpen, setDrawerOpen] = useState(false);

  return (
    <div className="space-y-5">
      <CatalogSection
        title={c.sectionTitle}
        description={c.sectionDesc}
        actions={
          <Button type="button" onClick={() => setDrawerOpen(true)}>
            <Settings2 className="size-3.5" aria-hidden />
            {c.editBrand}
          </Button>
        }
      >
        <CatalogList>
          <CatalogRow
            icon={
              <span className="inline-flex size-8 items-center justify-center rounded-md bg-accent text-label font-semibold text-on-accent">
                {brandMark(initial.name)}
              </span>
            }
            highlighted
            title={initial.name}
            meta={<Tag>{format(c.markTag, { mark: brandMark(initial.name) })}</Tag>}
            summary={c.nameSummary}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawerOpen(true)}>
                {c.renameAction}
              </Button>
            }
          />

          <CatalogRow
            icon={<Palette className="size-5" aria-hidden />}
            highlighted
            title={t.accentLabel}
            meta={
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-caption font-medium text-foreground">
                <span data-theme="light" data-accent={initial.accent} className="size-3 rounded-full bg-accent" aria-hidden />
                <span data-theme="dark" data-accent={initial.accent} className="size-3 rounded-full bg-accent" aria-hidden />
                <span>{t.accents[initial.accent]}</span>
              </span>
            }
            summary={c.accentSummary}
            actions={
              <Button type="button" variant="outline" onClick={() => setDrawerOpen(true)}>
                {c.changeAccent}
              </Button>
            }
          />
        </CatalogList>
      </CatalogSection>

      <CatalogSection title={t.previewTitle} description={c.previewDesc} badge={<Tag>{t.accents[initial.accent]}</Tag>}>
        <div className="p-5">
          <BrandingPreview name={initial.name} accent={initial.accent} />
        </div>
      </CatalogSection>

      <Drawer open={drawerOpen} onOpenChange={setDrawerOpen} title={t.title} description={c.drawerDesc}>
        {brandingForm}
      </Drawer>
    </div>
  );
}
