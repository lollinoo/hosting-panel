import type { Metadata } from "next";
import "./globals.css";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { I18nProvider } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { ThemeProvider } from "@/theme/provider";
import { getRequestTheme } from "@/theme/server";
import { mono, sans } from "./fonts";

export const metadata: Metadata = {
  title: "Hosting Panel",
  description:
    "Gestisci i tuoi siti e il tuo hosting in un unico posto.",
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getRequestLocale();
  const theme = await getRequestTheme();
  return (
    <html lang={locale} data-theme={theme} className={cn("h-full", sans.variable, mono.variable)}>
      <body className="min-h-full flex flex-col antialiased bg-background text-foreground">
        <I18nProvider locale={locale} messages={getMessages(locale)}>
          <ThemeProvider theme={theme}>{children}</ThemeProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
