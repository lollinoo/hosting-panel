"use client";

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
 * The time reads "Checked at 15:42" from `sm` up. On a phone it stays for a screen reader, beside the button, and is not drawn: the
 * bar is full there. The button has the one name, "Check again", so the time is not part of what it says.
 */
export function HealthTopBar({ checkedAt }: { checkedAt: string | null }) {
  const m = useMessages();
  const t = m.admin.health;
  const router = useRouter();
  const Refresh = ACTION_ICON.refresh;
  return (
    <TopBarActions>
      {checkedAt ? (
        <span suppressHydrationWarning className="sr-only sm:not-sr-only text-caption text-muted tabular-nums">
          {format(t.checkedAt, { time: formatZonedTime(checkedAt, m.common.dateLocale) })}
        </span>
      ) : null}
      <Button type="button" variant="ghost" size="icon" aria-label={t.checkAgain} onClick={() => router.refresh()}>
        <Refresh aria-hidden />
      </Button>
    </TopBarActions>
  );
}
