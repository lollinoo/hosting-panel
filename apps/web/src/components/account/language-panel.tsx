"use client";

import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { useLanguageChoice } from "@/components/shared/language-switch";
import { useMessages } from "@/i18n/provider";
import type { Locale } from "@/i18n";

/** The account page's language section: a select that saves the choice as soon as it changes, like the two words of the sign-in cards. */
export function AccountLanguagePanel({ csrfToken }: { csrfToken: string }) {
  const m = useMessages();
  const { locale, busy, failed, choose } = useLanguageChoice(csrfToken);
  return (
    <Panel title={m.account.languageTitle}>
      <div className="space-y-1.5 p-5">
        <Label htmlFor="account-language">{m.account.languageLabel}</Label>
        <NativeSelect
          id="account-language"
          wrapperClassName="max-w-xs"
          value={locale}
          disabled={busy}
          onChange={(e) => void choose(e.target.value as Locale)}
        >
          <option value="it" lang="it">
            {m.common.italian}
          </option>
          <option value="en" lang="en">
            {m.common.english}
          </option>
        </NativeSelect>
        {failed && (
          <p role="alert" className="text-caption text-down">
            {failed}
          </p>
        )}
      </div>
    </Panel>
  );
}
