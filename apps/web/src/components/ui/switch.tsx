"use client";

import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { FOCUS_RING } from "@/components/ui/focus";
import { cn } from "@/lib/utils";

/**
 * Accessible pill switch using DESIGN.md tokens (`role="switch"`).
 * Replaces bare browser checkboxes for on/off settings.
 */
export function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
  label,
  description,
  id,
  ariaLabel,
  ariaDescribedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
  description?: string;
  id?: string;
  ariaLabel?: string;
  ariaDescribedBy?: string;
}) {
  const button = (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={!label ? ariaLabel : undefined}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "border-accent bg-accent" : "border-control-border bg-surface-2",
        FOCUS_RING,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none block size-4 rounded-full transition-transform",
          checked ? "translate-x-5 bg-on-accent" : "translate-x-0.5 bg-control-border",
        )}
      />
    </button>
  );

  if (!label) return button;

  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <div className="min-w-0">
        <label htmlFor={id} className="block cursor-pointer text-body font-medium text-foreground">
          {label}
        </label>
        {description ? <p className="text-caption text-muted">{description}</p> : null}
      </div>
      {button}
    </div>
  );
}

/**
 * Accessible multi-select toggle chip (`aria-pressed`) for choosing option sets
 * such as notification alert groups without walls of bare checkboxes.
 */
export function ChipToggle({
  selected,
  onToggle,
  disabled = false,
  children,
}: {
  selected: boolean;
  onToggle: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "inline-flex min-h-10 items-center gap-2 rounded-md border px-3 py-1.5 text-left text-body transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        selected
          ? "border-accent bg-accent-soft font-medium text-foreground"
          : "border-border bg-surface text-muted hover:bg-hover hover:text-foreground",
        FOCUS_RING,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded border text-caption",
          selected ? "border-accent bg-accent text-on-accent" : "border-control-border bg-surface",
        )}
      >
        {selected ? <Check className="size-3" /> : null}
      </span>
      <span className="min-w-0">{children}</span>
    </button>
  );
}
