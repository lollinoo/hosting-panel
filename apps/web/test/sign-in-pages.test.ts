// The four pages a person sees before the panel (sign in, forgotten password, reset password, the forced change) each have
// one first-level heading: the card's title, in the card title's look. The branding header above the card is not a heading.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import { AuthFrame } from "@/components/auth/auth-frame";
import { ChangePasswordForm } from "@/components/auth/change-password-form";
import { ConfirmEmailForm } from "@/components/auth/confirm-email-form";
import { ForgotPasswordView } from "@/components/auth/forgot-password-form";
import { LoginForm } from "@/components/auth/login-form";
import { ResetPasswordView } from "@/components/auth/reset-password-form";

const page = (child: ReactElement, m = en) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: createElement(AuthFrame, null, child) }));

const noop = () => {};
const forgot = (over: Partial<Parameters<typeof ForgotPasswordView>[0]> = {}) =>
  createElement(ForgotPasswordView, { sent: false, error: null, email: "", busy: false, onEmail: noop, onSubmit: noop, ...over });
const reset = (over: Partial<Parameters<typeof ResetPasswordView>[0]> = {}) =>
  createElement(ResetPasswordView, { token: "t".repeat(40), done: false, error: null, busy: false, onSubmit: noop, ...over });

const headings = (h: string) => [...h.matchAll(/<h([1-6])[\s>][^>]*>(.*?)<\/h\1>/g)].map((x) => ({ level: Number(x[1]), text: x[2]! }));
const h1Tag = (h: string) => /<h1 class="([^"]*)"/.exec(h)?.[1]?.split(/\s+/) ?? [];

const CASES = [
  ["sign in", () => createElement(LoginForm), (m: typeof en) => m.login.title],
  ["confirm email", () => createElement(ConfirmEmailForm), (m: typeof en) => m.account.details.confirmTitle],
  ["forgotten password", () => forgot(), (m: typeof en) => m.login.forgot.title],
  ["forgotten password, once sent", () => forgot({ sent: true }), (m: typeof en) => m.login.forgot.title],
  ["reset password", () => reset(), (m: typeof en) => m.login.reset.title],
  ["reset password, link refused", () => reset({ token: "" }), (m: typeof en) => m.login.reset.title],
  ["reset password, done", () => reset({ done: true }), (m: typeof en) => m.login.reset.title],
  ["forced password change", () => createElement(ChangePasswordForm, { csrfToken: "c" }), (m: typeof en) => m.account.changePasswordTitle],
] as const;

describe.each([
  ["en", en],
  ["it", itMsgs],
] as const)("the sign-in pages (%s)", (_l, m) => {
  it.each(CASES)("%s: the card's title is the page's one h1", (_name, child, title) => {
    const h = page(child(), m);
    expect(headings(h)).toEqual([{ level: 1, text: title(m) }]);
  });

  it.each(CASES)("%s: the h1 keeps the card title's look", (_name, child) => {
    const classes = h1Tag(page(child(), m));
    for (const c of ["text-section", "font-semibold", "text-foreground"]) expect(classes).toContain(c);
  });

  it("keeps the branding header above the card out of the headings", () => {
    const h = page(createElement(LoginForm), m);
    expect(h).toMatch(/<p title="[^"]*" class="[^"]*truncate[^"]*">/);
    expect(h.indexOf("truncate")).toBeLessThan(h.indexOf("<h1"));
  });
});

describe("the sign-in cards' buttons", () => {
  it("stay as wide as the card, in the sign-in form and in the forced change", () => {
    const login = page(createElement(LoginForm));
    expect(login).toMatch(new RegExp(`<button class="[^"]*\\bw-full\\b[^"]*" type="submit">${en.login.submit}</button>`));
    const change = page(createElement(ChangePasswordForm, { csrfToken: "c" }));
    expect(change).toMatch(new RegExp(`<button class="[^"]*\\bw-full\\b[^"]*" type="submit">${en.account.changePasswordSubmit}</button>`));
  });
});
