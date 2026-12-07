"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { BRANDING_ACCENT_KEYS, BRANDING_NAME_MAX, BrandingNameSchema } from "@hosting-panel/contracts";
import type { BrandingAccent, BrandingDto } from "@hosting-panel/contracts";
import { BrandingPreview } from "@/components/admin/branding-preview";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FOCUS_RING } from "@/components/ui/focus";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { cn } from "@/lib/utils";

const ENDPOINT = "/api/admin/branding";

export type NameProblem = "required" | "tooLong" | "notShown";

/** What is wrong with a typed name, by the API's own rules (the contracts' schema), or null when it is fine. */
export function nameProblem(name: string): NameProblem | null {
  const parsed = BrandingNameSchema.safeParse(name);
  if (parsed.success) return null;
  const codes = new Set(parsed.error.issues.map((i) => i.code));
  return codes.has("too_small") ? "required" : codes.has("too_big") ? "tooLong" : "notShown";
}

/**
 * The index of the swatch a key leads to, or null for a key that moves nothing, so it keeps its own job (Tab leaves the
 * group). The arrows wrap round, and Home and End go to the ends, as a radio group does.
 */
export function accentIndexAfterKey(key: string, index: number, count: number): number | null {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * The Branding form: the panel's name and its accent colour, with a live preview in the light and the dark theme. The
 * choice is saved with one PATCH, and the page is read again so the sidebar, the tab and the colours follow at once.
 */
export function BrandingForm({ csrfToken, initial }: { csrfToken: string; initial: BrandingDto }) {
  const m = useMessages();
  const t = m.admin.branding;
  const router = useRouter();
  const nameId = useId();
  const helpId = useId();
  const errorId = useId();
  const accentLabelId = useId();
  const swatches = useRef<(HTMLButtonElement | null)[]>([]);
  const nameInput = useRef<HTMLInputElement>(null);

  const [saved, setSaved] = useState<BrandingDto>(initial); // what the server holds, which "nothing changed" is told against
  const [name, setName] = useState(initial.name);
  const [accent, setAccent] = useState<BrandingAccent>(initial.accent);
  const [problem, setProblem] = useState<NameProblem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const changed = trimmed !== saved.name || accent !== saved.accent;

  // Any edit takes the last outcome away: the notice would no longer be true, and the error is about the earlier choice.
  const clearOutcome = () => {
    setError(null);
    setNotice(null);
  };

  const choose = (next: BrandingAccent) => {
    setAccent(next);
    clearOutcome();
  };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    const found = nameProblem(name);
    setProblem(found);
    if (found) {
      // Focus would stay on Save, and a reader would say nothing of the error. On the field it announces the field as
      // invalid, with its error as the description (the attributes are in place by the time the page is painted). When
      // the focus is already there (Enter in the field) focus() moves nothing, so the live region below says it.
      nameInput.current?.focus();
      return;
    }
    const input = { name: trimmed, accent };
    setBusy(true);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(input),
      });
      const json = await res.json().catch(() => null);
      if (res.ok) {
        setSaved(input);
        setName(input.name);
        setNotice(t.saved);
        router.refresh();
        return;
      }
      setError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  const describedBy = problem ? `${helpId} ${errorId}` : helpId;

  return (
    <form className="space-y-6" onSubmit={save} noValidate>
      <Card>
        <CardHeader>
          <CardTitle>{t.settingsTitle}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>{t.nameLabel}</Label>
            <Input
              id={nameId}
              ref={nameInput}
              value={name}
              maxLength={BRANDING_NAME_MAX}
              autoComplete="off"
              aria-invalid={problem ? true : undefined}
              aria-describedby={describedBy}
              onChange={(e) => {
                setName(e.target.value);
                setProblem(null);
                clearOutcome();
              }}
            />
            <div>
              <p id={helpId} className="text-caption text-muted">
                {t.nameHelp}
              </p>
              {/* Rendered empty from the start and only its text changes: a live region that is inserted with its text
                  already in it is often not announced (WCAG 4.1.3). The field points at it only while it holds an error. */}
              <p id={errorId} role="status" aria-live="polite" className={cn("text-caption text-down", problem && "mt-1.5")}>
                {problem ? format(t.nameErrors[problem], { max: BRANDING_NAME_MAX }) : null}
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <p id={accentLabelId} className="text-label font-medium text-text-2">
              {t.accentLabel}
            </p>
            <div role="radiogroup" aria-labelledby={accentLabelId} className="flex flex-wrap gap-2">
              {BRANDING_ACCENT_KEYS.map((key, i) => {
                const checked = key === accent;
                return (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked ? 0 : -1}
                    ref={(el) => {
                      swatches.current[i] = el;
                    }}
                    onClick={() => choose(key)}
                    onKeyDown={(e) => {
                      const next = accentIndexAfterKey(e.key, i, BRANDING_ACCENT_KEYS.length);
                      if (next === null) return;
                      e.preventDefault();
                      choose(BRANDING_ACCENT_KEYS[next]!);
                      swatches.current[next]?.focus();
                    }}
                    className={cn(
                      "flex items-center gap-2.5 rounded-md border bg-surface px-3 py-2 text-body text-foreground transition-colors hover:bg-hover",
                      FOCUS_RING,
                      checked ? "border-foreground" : "border-border-strong",
                    )}
                  >
                    {/* Both colours of the accent, the light one then the dark one, so the choice is judged in either theme. */}
                    <span aria-hidden className="flex h-5 w-10 shrink-0 overflow-hidden rounded-sm border border-border">
                      <span data-theme="light" data-accent={key} className="h-full w-1/2 bg-accent" />
                      <span data-theme="dark" data-accent={key} className="h-full w-1/2 bg-accent" />
                    </span>
                    {t.accents[key]}
                    {/* The check marks the choice by more than its colour. */}
                    {checked ? <Check aria-hidden className="size-4 shrink-0" /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t.previewTitle}</CardTitle>
        </CardHeader>
        <CardContent>
          <BrandingPreview name={trimmed} accent={accent} />
        </CardContent>
      </Card>

      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {notice ? (
        <Alert variant="ok" role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      ) : null}

      <Button type="submit" disabled={busy || !changed}>
        {busy ? t.saving : t.save}
      </Button>
    </form>
  );
}
