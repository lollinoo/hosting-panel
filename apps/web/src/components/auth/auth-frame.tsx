"use client";

import type { ReactNode } from "react";
import { resolveLocalizedText } from "@hosting-panel/contracts";
import { useBranding } from "@/branding/provider";
import { BrandFooter } from "@/components/shared/brand-footer";
import { BrandLogo } from "@/components/shared/brand-mark";
import { useLocale } from "@/i18n/provider";

/** The panel's logo (or mark), name and optional sign-in tagline, centred above a sign-in card. */
export function SignInHeader() {
  const branding = useBranding();
  const locale = useLocale();
  const hasLogo = Boolean(branding.assets.logoLight || branding.assets.logoDark);
  const hideName = hasLogo && branding.hideNameWithLogo;
  const tagline = resolveLocalizedText(branding.loginTagline, locale, { crossLocaleFallback: true });

  return (
    <div className="flex w-full max-w-sm min-w-0 flex-col items-center gap-1.5 text-center">
      <div className="flex w-full min-w-0 items-center justify-center gap-2.5">
        <BrandLogo name={branding.name} assets={branding.assets} size="md" decorative={!hideName} />
        {hideName ? (
          <span className="sr-only">{branding.name}</span>
        ) : (
          <p title={branding.name} className="min-w-0 truncate text-body font-semibold">
            {branding.name}
          </p>
        )}
      </div>
      {tagline ? <p className="text-caption text-muted">{tagline}</p> : null}
    </div>
  );
}

/** The ground of the pages a person sees before they reach the panel: header, card, and optional footer. */
export function AuthFrame({ children }: { children?: ReactNode }) {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-6 bg-surface-2/30 px-6 py-12">
      <SignInHeader />
      {children}
      <BrandFooter variant="auth" />
    </main>
  );
}
