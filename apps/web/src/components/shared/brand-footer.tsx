"use client";

import { hasBrandingFooterContent, resolveLocalizedText, type BrandingDto } from "@hosting-panel/contracts";
import { useBranding } from "@/branding/provider";
import { FOCUS_RING } from "@/components/ui/focus";
import { useLocale, useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/**
 * Renders the configured institutional copyright/footer text and public links (`support`, `website`,
 * `privacy`, `terms`, `supportEmail`). Renders nothing when no footer content is configured.
 */
export function BrandFooter({
  variant,
  branding: override,
}: {
  variant: "auth" | "sidebar";
  branding?: Pick<BrandingDto, "footerText" | "links">;
}) {
  const ctx = useBranding();
  const branding = override ?? ctx;
  const locale = useLocale();
  const m = useMessages();

  if (!hasBrandingFooterContent(branding)) return null;

  const t = m.shell.brandingLinks;
  const footerText = resolveLocalizedText(branding.footerText, locale, { crossLocaleFallback: true });
  const { links } = branding;

  const items: Array<{ key: string; label: string; href: string; external: boolean }> = [];
  if (links.supportUrl) items.push({ key: "support", label: t.support, href: links.supportUrl, external: true });
  if (links.supportEmail) items.push({ key: "email", label: variant === "auth" ? links.supportEmail : t.contact, href: `mailto:${links.supportEmail}`, external: false });
  if (links.websiteUrl) items.push({ key: "website", label: t.website, href: links.websiteUrl, external: true });
  if (links.privacyUrl) items.push({ key: "privacy", label: t.privacy, href: links.privacyUrl, external: true });
  if (links.termsUrl) items.push({ key: "terms", label: t.terms, href: links.termsUrl, external: true });

  if (!footerText && !items.length) return null;
  if (variant === "auth") {
    return (
      <footer className="flex w-full max-w-sm flex-col items-center gap-2 text-center text-caption text-muted">
        {items.length > 0 ? (
          <nav aria-label={t.ariaLabel} className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
            {items.map((item) => (
              <a
                key={item.key}
                href={item.href}
                target={item.external ? "_blank" : undefined}
                rel={item.external ? "noopener noreferrer" : undefined}
                className={cn("rounded-sm text-muted underline-offset-4 hover:text-foreground hover:underline", FOCUS_RING)}
              >
                {item.label}
              </a>
            ))}
          </nav>
        ) : null}
        {footerText ? <p className="text-caption text-muted-2">{footerText}</p> : null}
      </footer>
    );
  }

  // Discreet sidebar footer (shown below account/theme/language controls)
  return (
    <div className="mt-2 space-y-1 border-t border-border-soft px-1.5 pt-2">
      {items.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-caption text-muted-2">
          {items.map((item) => (
            <a
              key={item.key}
              href={item.href}
              target={item.external ? "_blank" : undefined}
              rel={item.external ? "noopener noreferrer" : undefined}
              className={cn("rounded-sm text-muted-2 underline-offset-4 hover:text-foreground hover:underline", FOCUS_RING)}
            >
              {item.label}
            </a>
          ))}
        </div>
      ) : null}
      {footerText ? (
        <p title={footerText} className="truncate text-caption text-faint">
          {footerText}
        </p>
      ) : null}
    </div>
  );
}
