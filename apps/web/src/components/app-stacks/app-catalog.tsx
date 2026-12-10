"use client";

import { useState } from "react";
import type { CustomerAppTemplateSummaryDto } from "@hosting-panel/contracts";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/states";
import { Toolbar } from "@/components/ui/toolbar";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatCpu, formatMemory } from "./app-stack-view";
import { CatalogCard } from "./catalog-card";

export function filterCatalog(entries: readonly CustomerAppTemplateSummaryDto[], category: string | null): CustomerAppTemplateSummaryDto[] {
  return entries.filter((e) => category === null || e.category === category);
}

export function categoryLabel(m: Messages, category: string): string {
  const labels: Record<string, string> = m.apps.category;
  return Object.hasOwn(labels, category) ? labels[category]! : category;
}

export function AppCatalog({
  entries,
  categories,
  hrefBase = "/apps/new",
}: {
  entries: CustomerAppTemplateSummaryDto[];
  categories: string[];
  hrefBase?: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const [category, setCategory] = useState<string | null>(null);
  const t = m.apps.catalog;
  const shown = filterCatalog(entries, category);
  const filter = (value: string | null, label: string) => (
    <Button
      key={value ?? ""}
      type="button"
      variant={category === value ? "default" : "outline"}
      aria-pressed={category === value}
      onClick={() => setCategory(value)}
    >
      {label}
    </Button>
  );

  return (
    <div className="space-y-6">
      {entries.length === 0 ? (
        <EmptyState title={t.empty} />
      ) : (
        <>
          <Toolbar>
            <div role="group" aria-label={t.filterLabel} className="flex flex-wrap items-center gap-2">
              {filter(null, t.all)}
              {categories.map((c) => filter(c, categoryLabel(m, c)))}
            </div>
          </Toolbar>
          {shown.length === 0 ? (
            <EmptyState title={t.noMatch} />
          ) : (
            <div className="grid gap-5 sm:grid-cols-2">
              {shown.map((e) => (
                <CatalogCard
                  key={e.id}
                  href={`${hrefBase}/${encodeURIComponent(e.id)}`}
                  label={format(t.chooseNamed, { name: e.name })}
                  title={e.name}
                  tag={categoryLabel(m, e.category)}
                  description={e.description}
                  facts={[
                    `${format(e.componentCount === 1 ? t.componentsOne : t.components, { n: e.componentCount })} · ${format(t.resources, { cpu: formatCpu(e.cpuMilli, locale), memory: formatMemory(e.memoryBytes, locale) })}`,
                    `${e.volumeCount > 0 ? t.keepsData : t.noData} · ${e.hasIngress ? t.web : t.noWeb} · ${format(t.version, { n: e.versionNumber })}`,
                  ]}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
