import type { ReactNode } from "react";
import { AuthFrame } from "@/components/auth/auth-frame";
import { getMessages } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { getRequestLocale } from "@/i18n/server";

/** Keep the form mounted on locale refresh so its fragment token stays in memory. */
export async function publicAccountFrame(form: ReactNode) {
  const locale = await getRequestLocale("public");
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <div lang={locale}>
        <AuthFrame>{form}</AuthFrame>
      </div>
    </I18nProvider>
  );
}
