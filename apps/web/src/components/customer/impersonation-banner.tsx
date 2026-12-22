"use client";

import * as React from "react";
import type { ImpersonationDto } from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { visitPrefix } from "@/lib/impersonation";

function backToUsers() {
  window.location.replace("/admin/users");
}

/** The Users page can revoke the same visit even after the customer tab closes. */
export function ImpersonationBanner({
  visit,
  csrfToken,
  onRevoke,
}: {
  visit: ImpersonationDto;
  csrfToken: string;
  onRevoke?: () => void;
}) {
  const m = useMessages();
  const t = m.admin.users.impersonation;
  const url = onRevoke ? `/api/admin/impersonation/${visit.id}` : `${visitPrefix(visit)}/api/impersonation/${visit.id}`;
  const ended = onRevoke ?? backToUsers;
  const expiry = Date.parse(visit.expiresAt);
  const [now, setNow] = React.useState(Date.now);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const seconds = Math.max(0, Math.ceil((expiry - now) / 1000));
  const remaining = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  React.useEffect(() => {
    const clock = setInterval(() => {
      const current = Date.now();
      if (current >= expiry) {
        clearInterval(clock);
        ended();
      } else setNow(current);
    }, 1000);
    return () => clearInterval(clock);
  }, [expiry, ended]);

  React.useEffect(() => {
    if (onRevoke) return;
    const controller = new AbortController();
    async function check() {
      const res = await fetch(url, { cache: "no-store", signal: controller.signal }).catch(() => null);
      if (!controller.signal.aborted && res && [401, 403, 404].includes(res.status)) backToUsers();
    }
    const timer = setInterval(check, 15_000);
    window.addEventListener("focus", check);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [onRevoke, url]);

  async function end() {
    setBusy(true);
    setError(null);
    const res = await fetch(url, { method: "DELETE", headers: { "X-CSRF-Token": csrfToken } }).catch(() => null);
    if (res?.ok || (!onRevoke && (res?.status === 401 || res?.status === 404))) return ended();
    const body = await res?.json().catch(() => null);
    setError(errorMessage(m, refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason)));
    setBusy(false);
  }

  return (
    <div className={onRevoke ? "bg-background" : "sticky top-14 z-20 bg-background"}>
      <div className="border-b bg-warn-bg py-2 text-body text-warn">
        <div className={onRevoke ? "px-5" : "mx-auto w-full max-w-360 px-4 sm:px-8"}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="min-w-0 flex-1 basis-64 wrap-anywhere font-medium">
              {format(t.active, visit)}
            </span>
            <div className="flex flex-wrap items-center gap-3">
              <span role="timer" className="tabular-nums" suppressHydrationWarning>{t.remaining} {remaining}</span>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={end}>
                <ACTION_ICON.leave aria-hidden />
                {onRevoke ? t.revoke : t.end}
              </Button>
            </div>
          </div>
          {error && <p role="alert" className="mt-1 text-down">{error}</p>}
        </div>
      </div>
    </div>
  );
}
