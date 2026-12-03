"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/**
 * A button that puts a value the page shows on the clipboard (#68): the name of a database or of its user, on the page that
 * says what to type into a connected application. The value is what the page already shows as text, never a private one,
 * and it is not kept anywhere but where the page got it from.
 */
export function CopyValue({ value, label, owner }: { value: string; label: string; owner?: string }) {
  const t = useMessages().apps.links;
  const [copy, setCopy] = useState<"no" | "copied" | "failed">("no");

  async function copyIt() {
    try {
      await navigator.clipboard.writeText(value);
      setCopy("copied");
    } catch {
      // No clipboard, or the browser refused: the value is on the page to be selected and copied by hand.
      setCopy("failed");
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" aria-label={owner === undefined ? format(t.copyNamed, { label }) : format(t.copyNamedOf, { label, name: owner })} onClick={copyIt}>
        {t.copy}
      </Button>
      <span role="status" className="text-xs text-muted-foreground">
        {copy === "copied" ? t.copied : copy === "failed" ? t.copyFailed : null}
      </span>
    </>
  );
}
