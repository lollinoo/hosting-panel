"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { TopBarActions } from "@/components/layout/top-bar-actions";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { formatZonedTime } from "@/lib/admin-alerts";

/**
 * What Health says about itself in the top bar: when the report was made, and a button to ask for a new one. Both are about the page
 * as a whole and not about one panel, so they sit in the bar (DESIGN.md, "Top bar") and not in the page's header, which is for what
 * the administrator can do with the things on the page.
 *
 * The time reads "Checked at 15:42" from `lg` up. Below it stays for a screen reader, beside the button, and is not drawn: the bar
 * has no room for it there (the customer's search is 280 px wide from `sm`). The button has the one name, "Check again", so the time is not part of what it says. While the page is read again
 * the button is disabled and busy.
 */
export function HealthTopBar({ checkedAt }: { checkedAt: string | null }) {
  const m = useMessages();
  const t = m.admin.health;
  const router = useRouter();
  // The time shows minutes only, so a second click in the same minute would change nothing that can be seen or heard: while the
  // page is read again the button says so (`disabled`, `aria-busy`).
  const [pending, startTransition] = React.useTransition();
  const Refresh = ACTION_ICON.refresh;
  return (
    <TopBarActions>
      {checkedAt ? (
        <span suppressHydrationWarning className="sr-only lg:not-sr-only text-caption text-muted tabular-nums">
          {format(t.checkedAt, { time: formatZonedTime(checkedAt, m.common.dateLocale) })}
        </span>
      ) : null}
      <Button type="button" variant="ghost" size="icon" aria-label={t.checkAgain} disabled={pending} aria-busy={pending} onClick={() => startTransition(() => router.refresh())}>
        <Refresh aria-hidden />
      </Button>
    </TopBarActions>
  );
}
