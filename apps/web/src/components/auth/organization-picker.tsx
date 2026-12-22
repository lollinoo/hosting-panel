"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import type { MeMembershipDto } from "@hosting-panel/contracts";
import { useCompanyTabs } from "@/components/customer/company-tabs";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { errorMessage } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";

export function OrganizationPicker({ choices, activeId, csrfToken }: {
  choices: MeMembershipDto[] | null;
  activeId?: string | null;
  csrfToken: string;
}) {
  const m = useMessages();
  const notifyTabs = useCompanyTabs();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function select(organizationId?: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(organizationId ? "/api/session/organizations" : "/api/session/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ organizationId }),
      });
      if (res.ok) {
        if (organizationId) notifyTabs();
        // Reload the root layout and drop the previous organization's cached pages.
        window.location.replace(organizationId ? "/apps" : "/login");
        return;
      }
      const { error } = await res.json();
      setError(errorMessage(m, refusalCode(error?.code, error?.details?.[0]?.reason)));
    } catch {
      setError(m.shell.loadErrorBody);
    }
    setBusy(false);
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <CardTitle asChild><h1>{m.shell.switcher.chooseOrganization}</h1></CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {choices?.map(({ organizationId, organizationName }) => (
          <Button key={organizationId} type="button" variant="outline" className="w-full justify-between"
            disabled={busy} aria-current={activeId === organizationId || undefined} onClick={() => select(organizationId)}>
            <span className="truncate" title={organizationName}>{organizationName}</span>
            {activeId === organizationId ? <Check aria-hidden /> : null}
          </Button>
        ))}
        {error || !choices ? <p role="alert" className="text-caption text-down">{error ?? m.shell.loadErrorBody}</p> : null}
        <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={() => select()}>
          {m.common.logout}
        </Button>
      </CardContent>
    </Card>
  );
}
