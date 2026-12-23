import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import ConfirmEmailPage, { generateMetadata as confirmTitle } from "@/app/confirm-email/page";
import ForgotPasswordPage, { generateMetadata as forgotTitle } from "@/app/forgot-password/page";
import ResetPasswordPage, { generateMetadata as resetTitle } from "@/app/reset-password/page";
import { getMessages, LOCALE_COOKIE } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { getRequestLocale } from "@/i18n/server";

const readAccount = vi.hoisted(() => vi.fn());
const cookie = vi.hoisted(() => ({ value: "it" }));
vi.mock("@/lib/server-api", () => ({ readAccount }));
vi.mock("@/lib/branding", () => ({ getBranding: async () => ({ name: "Panel" }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => name === LOCALE_COOKIE ? cookie : undefined }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe.each([true, false])("public account forms with a session = %s", (signedIn) => {
  it.each(["en", "it"] as const)("uses the %s choice without overriding the account", async (locale) => {
    const other = locale === "it" ? "en" : "it";
    const user = { locale: other };
    readAccount.mockResolvedValue(signedIn ? { session: { user }, response: { ok: true, data: { data: { user } } } } : null);
    cookie.value = locale;
    const m = getMessages(locale);
    for (const [page, metadata, title] of [
      [ConfirmEmailPage, confirmTitle, m.account.details.confirmTitle],
      [ForgotPasswordPage, forgotTitle, m.login.forgot.title],
      [ResetPasswordPage, resetTitle, m.login.reset.title],
    ] as const) {
      const current = await getRequestLocale();
      expect(current).toBe(signedIn ? other : locale);
      const html = renderToStaticMarkup(createElement(I18nProvider, {
        locale: current, messages: getMessages(current), children: await page(),
      }));
      expect(html).toContain(title);
      expect(html).toMatch(new RegExp(`<button[^>]*lang="${locale}"[^>]*aria-pressed="true"`));
      expect(await metadata()).toEqual({ title: { absolute: `${title} - Panel` } });
    }
  });
});
