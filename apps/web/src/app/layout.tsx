import type { Metadata } from "next";
import { brandingAssetUrl, resolveLocalizedText } from "@hosting-panel/contracts";
import "./globals.css";
import { BrandingProvider } from "@/branding/provider";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { I18nProvider } from "@/i18n/provider";
import { getBranding } from "@/lib/branding";
import { cn } from "@/lib/utils";
import { ThemeProvider } from "@/theme/provider";
import { getRequestTheme } from "@/theme/server";
import { mono, sans } from "./fonts";

const DEFAULT_META_DESCRIPTION = "Gestisci i tuoi siti e il tuo hosting in un unico posto.";

// The tab shows the panel's name; a page that has its own title writes "<title> - <name>" itself (`pageTitle`). The layout
// gives no title template: Next fills every %s of a template, so a name that held one would change the title of every page.
// `getBranding` is cached for the request, so the title and the page below read the route once.
export async function generateMetadata(): Promise<Metadata> {
  const [branding, locale] = await Promise.all([getBranding(), getRequestLocale()]);
  const description =
    resolveLocalizedText(branding.metaDescription, locale, { crossLocaleFallback: true }) ?? DEFAULT_META_DESCRIPTION;
  const faviconUrl = brandingAssetUrl(branding.assets.favicon);
  return {
    title: branding.name,
    description,
    ...(faviconUrl && branding.assets.favicon
      ? { icons: { icon: [{ url: faviconUrl, type: branding.assets.favicon.mimeType }] } }
      : {}),
  };
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getRequestLocale();
  const theme = await getRequestTheme();
  const branding = await getBranding();
  // The accent is written here, next to the theme, so the first paint has the stored colour with no script. The theme
  // menu only ever changes `data-theme` (theme.ts), so it never takes the accent away.
  return (
    <html lang={locale} data-theme={theme} data-accent={branding.accent} className={cn("h-full", sans.variable, mono.variable)}>
      <body className="min-h-full flex flex-col antialiased bg-background text-foreground">
        <I18nProvider locale={locale} messages={getMessages(locale)}>
          <ThemeProvider theme={theme}>
            <BrandingProvider branding={branding}>{children}</BrandingProvider>
          </ThemeProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
