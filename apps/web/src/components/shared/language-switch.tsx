"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { errorMessage, LOCALE_COOKIE, type Locale } from "@/i18n";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { useLocale, useMessages } from "@/i18n/provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** The language in force, and what a choice does. `failed` is the sentence the last choice left, or null. */
export type LanguageChoice = { locale: Locale; busy: boolean; failed: string | null; choose(next: Locale): Promise<void> };

/** Logged in (csrfToken given): saves the choice on the account. Logged out: remembers it in a cookie. */
export function useLanguageChoice(csrfToken?: string): LanguageChoice {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  // The sentence the last choice left: a page kept open across a new sign-in is to be reloaded, any other refusal is a general failure.
  const [failed, setFailed] = useState<string | null>(null);

  async function choose(next: Locale) {
    if (next === locale || busy) return;
    setFailed(null);
    if (csrfToken) {
      setBusy(true);
      try {
        const res = await fetch("/api/account/locale", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
          body: JSON.stringify({ locale: next }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: { code?: string; details?: { reason?: string }[] } } | null;
          return setFailed(refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason) === CSRF_STALE_CODE ? errorMessage(m, CSRF_STALE_CODE) : m.errors.generic);
        }
      } catch {
        return setFailed(m.errors.generic);
      } finally {
        setBusy(false);
      }
    } else {
      document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
    }
    // Re-renders the root layout too, which owns the I18nProvider locale.
    router.refresh();
  }

  return { locale, busy, failed, choose };
}

export function LanguageSwitch({ csrfToken, className }: { csrfToken?: string; className?: string }) {
  const m = useMessages();
  const { locale, busy, failed, choose } = useLanguageChoice(csrfToken);

  return (
    <div className={cn("flex items-center gap-2 text-caption", className)}>
      <div role="group" aria-label={m.common.language} className="flex gap-2 text-muted-foreground">
        {(["it", "en"] as const).map((l) => (
          <button
            key={l}
            type="button"
            lang={l}
            onClick={() => choose(l)}
            aria-pressed={locale === l}
            disabled={busy}
            className={locale === l ? "font-semibold text-foreground" : "hover:underline"}
          >
            {l === "it" ? m.common.italian : m.common.english}
          </button>
        ))}
      </div>
      {failed && (
        <span role="alert" className="text-destructive">
          {failed}
        </span>
      )}
    </div>
  );
}

/**
 * The language as a menu, for the sidebar footer: a button with the language's two letters, and the two languages as
 * radio items, each in its own language. It holds no state: the footer owns the choice, because the footer shows its refusal.
 */
export function LanguageMenu({ choice }: { choice: LanguageChoice }) {
  const m = useMessages();
  // "name: value", like the theme button beside it.
  const label = `${m.common.language}: ${choice.locale === "it" ? m.common.italian : m.common.english}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-8 px-2 text-label" disabled={choice.busy} aria-label={label} title={label}>
          {choice.locale.toUpperCase()}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top">
        <DropdownMenuRadioGroup value={choice.locale} onValueChange={(v) => void choice.choose(v as Locale)}>
          <DropdownMenuRadioItem value="it" lang="it">
            {m.common.italian}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="en" lang="en">
            {m.common.english}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
