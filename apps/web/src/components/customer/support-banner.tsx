"use client";

import * as React from "react";
import { PLATFORM_OPS_ORG_ID, type SupportAccessDto } from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { errorMessage, format } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";

/**
 * Ends the support visit: asks the server to end it and, once it has, goes to the administrator's applications. A refusal is
 * the message in `error`, and the visit stays. Two places end a visit (the banner's Leave and the account switcher's menu), and
 * both run this one request, so the CSRF header and the refusal handling are in one place.
 */
export function useLeaveVisit(csrfToken: string): { busy: boolean; error: string | null; leave(): Promise<void> } {
  const m = useMessages();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function leave() {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/admin/support-access", { method: "DELETE", headers: { "X-CSRF-Token": csrfToken } }).catch(() => null);
    if (res?.ok) return window.location.assign("/admin/sites");
    const body = (await res?.json().catch(() => null)) as { error?: { code?: string; details?: { reason?: string }[] } } | null;
    setError(errorMessage(m, refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason)));
    setBusy(false);
  }

  return { busy, error, leave };
}

/** Support view mark: whose sites, until when, and Leave (ends the visit, back to the admin sites). */
export function SupportBanner({ support, csrfToken }: { support: SupportAccessDto; csrfToken: string }) {
  const m = useMessages();
  const t = m.shell.support;
  const { busy, error, leave } = useLeaveVisit(csrfToken);
  // Formatted in the browser's time zone; the server render may differ, hence suppressHydrationWarning.
  const time = new Date(support.expiresAt).toLocaleTimeString(m.common.dateLocale, { hour: "2-digit", minute: "2-digit" });
  const text =
    support.organizationId === PLATFORM_OPS_ORG_ID
      ? format(t.markUnassigned, { time })
      : format(t.mark, { name: support.organizationName, time });

  return (
    <div role="status" className="border-b bg-warn-bg py-2 text-body text-warn">
      <div className="mx-auto flex w-full max-w-290 flex-wrap items-center justify-between gap-3 px-4 sm:px-8">
        <span suppressHydrationWarning>{text}</span>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={leave}>
          <ACTION_ICON.leave aria-hidden />
          {t.leave}
        </Button>
      </div>
      {error && <p role="alert" className="mx-auto mt-1 w-full max-w-290 px-4 text-destructive sm:px-8">{error}</p>}
    </div>
  );
}
