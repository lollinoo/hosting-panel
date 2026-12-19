"use client";

import { useId } from "react";
import { Palette } from "lucide-react";
import { EMPTY_BRANDING_ASSETS, type BrandingAccent, type BrandingAssetsMap } from "@hosting-panel/contracts";
import { BrandLogo } from "@/components/shared/brand-mark";
import { buttonVariants } from "@/components/ui/button";
import { useMessages } from "@/i18n/provider";

type Theme = "light" | "dark";

/**
 * What the choice looks like: the same sample in the light theme and in the dark one, side by side from `md` and one under
 * the other on a phone. `name` is what is typed now, trimmed, so the mark/logo and the name follow the field live.
 *
 * Each box sets `data-theme` and `data-accent` on the same element, which shows that pair whatever the page around it is
 * (DESIGN.md, "Branding"). The sample is a picture: its parts are spans, so nothing in it takes the focus or leads anywhere.
 */
export function BrandingPreview({
  name,
  accent,
  assets = EMPTY_BRANDING_ASSETS,
  hideNameWithLogo = false,
}: {
  name: string;
  accent: BrandingAccent;
  assets?: BrandingAssetsMap;
  hideNameWithLogo?: boolean;
}) {
  const m = useMessages();
  const t = m.admin.branding;
  const lightId = useId();
  const darkId = useId();
  const hasLogo = Boolean(assets.logoLight || assets.logoDark);
  const hideName = hasLogo && hideNameWithLogo;

  const box = (theme: Theme, labelId: string, label: string) => (
    <div
      data-theme={theme}
      data-accent={accent}
      role="group"
      aria-labelledby={labelId}
      className="min-w-0 space-y-3 rounded-lg border border-border bg-bg p-4 text-foreground"
    >
      <p id={labelId} className="text-label font-medium text-text-2">
        {label}
      </p>
      <div aria-hidden="true" className="space-y-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandLogo name={name} assets={assets} size="sm" decorative />
          {!hideName ? <span className="truncate text-body font-semibold">{name}</span> : null}
        </div>
        <span className="flex h-8.5 items-center gap-2.5 rounded-md bg-accent-soft px-2.5 text-body font-medium text-accent">
          <Palette aria-hidden className="size-4 shrink-0" />
          <span className="truncate">{m.admin.nav.branding}</span>
        </span>
        <div className="flex flex-wrap items-center gap-4">
          <span className={buttonVariants()}>{t.previewButton}</span>
          <span className="text-body text-accent underline underline-offset-4">{t.previewLink}</span>
        </div>
      </div>
    </div>
  );

  return (
    <div className="grid gap-4 md:grid-cols-2">
      {box("light", lightId, t.previewLight)}
      {box("dark", darkId, t.previewDark)}
    </div>
  );
}
