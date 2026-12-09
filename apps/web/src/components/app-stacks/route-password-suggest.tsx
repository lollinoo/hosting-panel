"use client";

import { useState, type RefObject } from "react";
import { generateAppRoutePassword } from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** The password field back to what it was: empty, and hiding what is typed. */
export function clearRoutePasswordField(field: HTMLInputElement | null): void {
  if (!field) return;
  field.value = "";
  field.type = "password";
}

/**
 * «Suggest a password» for the password field of a protected address (#347, ADR-0037 R3) and for the password a customer
 * sets for a built-in database (#68, ADR-0039). It draws a password from the
 * secure random source, writes it into the form's own field and shows it there as text, once, with a button to copy it.
 * It is written to the field and nowhere else: not kept in the page's state, not stored, not sent anywhere but by the
 * save request that reads the field, and not shown again once the form is closed.
 */
export function RoutePasswordSuggest({
  id,
  fieldRef,
  busy,
  suggestedText,
  onSuggest,
  fieldLabel,
}: {
  /** Prefix of the ids of this part, so two forms on a page never share one. */
  id: string;
  /** The password field of the form this sits in. */
  fieldRef: RefObject<HTMLInputElement | null>;
  busy: boolean;
  /** What the line under the buttons says once a password was written, when the form has more to say than the default: where the password is used and what to do before going on. */
  suggestedText?: string;
  /** Called after a password was written, so the form can stop showing the refusal of the one it replaced. */
  onSuggest?: () => void;
  /** The name of the field, when a form has more than one: it goes into the buttons' accessible names so they differ. */
  fieldLabel?: string;
}) {
  const t = useMessages().apps.domains.options;
  const [suggested, setSuggested] = useState(false);
  const [copy, setCopy] = useState<"no" | "yes" | "failed">("no");

  function suggest() {
    const field = fieldRef.current;
    if (!field) return;
    field.value = generateAppRoutePassword();
    field.type = "text";
    setSuggested(true);
    setCopy("no");
    onSuggest?.();
  }

  async function copyIt() {
    const field = fieldRef.current;
    if (!field) return;
    try {
      await navigator.clipboard.writeText(field.value);
      setCopy("yes");
    } catch {
      // No clipboard, or the browser refused: the password is still in the field to be copied by hand.
      setCopy("failed");
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Button id={`${id}-suggest`} type="button" variant="outline" disabled={busy} onClick={suggest} aria-label={fieldLabel === undefined ? undefined : format(t.suggestFor, { label: fieldLabel })}>
          <ACTION_ICON.password aria-hidden />
          {t.suggest}
        </Button>
        {suggested && (
          <Button id={`${id}-copy`} type="button" variant="outline" disabled={busy} onClick={copyIt} aria-label={fieldLabel === undefined ? undefined : format(t.copyFor, { label: fieldLabel })}>
            <ACTION_ICON.copy aria-hidden />
            {t.copy}
          </Button>
        )}
      </div>
      <p id={`${id}-suggest-status`} role="status" className="text-caption text-muted">
        {copy === "yes" ? t.copied : copy === "failed" ? t.copyFailed : suggested ? (suggestedText ?? t.suggested) : null}
      </p>
    </div>
  );
}
