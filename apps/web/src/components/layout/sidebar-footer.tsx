"use client";

import { AccountMenu } from "@/components/layout/account-menu";
import { BrandFooter } from "@/components/shared/brand-footer";
import { LanguageMenu, useLanguageChoice } from "@/components/shared/language-switch";
import { ThemeMenu } from "@/components/shared/theme-menu";
import { useMessages } from "@/i18n/provider";

/**
 * The foot of both sidebars (DESIGN.md, "The shell"): the person, then the theme and the language. The person's second line
 * is the role for an administrator and the customer's name for a customer. The footer owns the language choice, because it
 * is the footer that shows a refusal, above the row.
 */
export function SidebarFooter({
  name,
  email,
  csrfToken,
  who,
  customerName,
}: {
  name: string;
  email?: string;
  csrfToken: string;
  who: "admin" | "customer";
  customerName?: string | null;
}) {
  const m = useMessages();
  const choice = useLanguageChoice(csrfToken);
  const role = who === "admin" ? m.shell.roleAdmin : customerName || null;
  return (
    <div>
      {choice.failed && (
        <p role="alert" className="px-1.5 pb-1 text-caption text-destructive">
          {choice.failed}
        </p>
      )}
      <div className="flex items-center gap-1">
        <AccountMenu name={name} email={email} role={role} csrfToken={csrfToken} notifications={who === "customer"} />
        <ThemeMenu side="top" />
        <LanguageMenu choice={choice} />
      </div>
      <BrandFooter variant="sidebar" />
    </div>
  );
}
