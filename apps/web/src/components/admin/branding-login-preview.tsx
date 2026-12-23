"use client";

import { useId } from "react";
import {
  resolveLocalizedText,
  type BrandingAccent,
  type BrandingLinks,
  type BrandingLocale,
  type LocalizedBrandingText,
} from "@hosting-panel/contracts";
import { BrandLogo, type PreviewAssets } from "@/components/shared/brand-mark";
import { buttonVariants } from "@/components/ui/button";
import { getMessages } from "@/i18n";

/**
 * Non-interactive live preview of the sign-in screen and its footer links in the active content language.
 */
export function BrandingLoginPreview({
  name,
  accent,
  assets,
  hideNameWithLogo,
  loginTagline,
  footerText,
  links,
  locale,
}: {
  name: string;
  accent: BrandingAccent;
  assets: PreviewAssets;
  hideNameWithLogo: boolean;
  loginTagline: LocalizedBrandingText;
  footerText: LocalizedBrandingText;
  links: BrandingLinks;
  locale: BrandingLocale;
}) {
  const m = getMessages(locale);
  const t = m.admin.branding;
  const lt = m.shell.brandingLinks;
  const labelId = useId();

  const hasLogo = Boolean(assets.logoLight || assets.logoDark);
  const hideName = hasLogo && hideNameWithLogo;
  const tagline = resolveLocalizedText(loginTagline, locale, { crossLocaleFallback: true });
  const footer = resolveLocalizedText(footerText, locale, { crossLocaleFallback: true });

  const linkLabels: string[] = [];
  if (links.supportUrl) linkLabels.push(lt.support);
  if (links.supportEmail) linkLabels.push(links.supportEmail);
  if (links.websiteUrl) linkLabels.push(lt.website);
  if (links.privacyUrl) linkLabels.push(lt.privacy);
  if (links.termsUrl) linkLabels.push(lt.terms);
  const hasFooter = linkLabels.length > 0 || Boolean(footer);

  return (
    <div
      lang={locale}
      data-theme="light"
      data-accent={accent}
      role="group"
      aria-labelledby={labelId}
      className="rounded-lg border border-border bg-bg p-6 text-foreground"
    >
      <p id={labelId} className="sr-only">
        {t.loginPreviewTitle}
      </p>
      <div aria-hidden="true" className="mx-auto flex max-w-sm flex-col items-center gap-4 text-center">
        <div className="flex flex-col items-center gap-1.5">
          <div className="flex items-center justify-center gap-2.5">
            <BrandLogo name={name} assets={assets} size="md" decorative />
            {!hideName ? <span className="truncate text-body font-semibold">{name}</span> : null}
          </div>
          {tagline ? <span className="text-caption text-muted">{tagline}</span> : null}
        </div>

        <div className="w-full space-y-3 rounded-lg border border-border bg-surface p-4 text-left">
          <p className="text-section text-foreground">{t.loginPreviewCardTitle}</p>
          <div className="h-8 rounded-md border border-control-border bg-surface-2" />
          <div className="h-8 rounded-md border border-control-border bg-surface-2" />
          <span className={`${buttonVariants()} w-full`}>{t.loginPreviewButton}</span>
        </div>

        {hasFooter ? (
          <div className="space-y-1 text-caption text-muted">
            {linkLabels.length > 0 ? (
              <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
                {linkLabels.map((label) => (
                  <span key={label} className="underline underline-offset-4">
                    {label}
                  </span>
                ))}
              </div>
            ) : null}
            {footer ? <p className="text-caption text-muted-2">{footer}</p> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
