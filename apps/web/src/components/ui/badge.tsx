import * as React from "react";
import { cn } from "@/lib/utils";
import { StatusPill, type Tone } from "@/components/ui/status-pill";

/**
 * The names a badge takes: the five tone names, and the three names the callers used before the tones existed. Every one
 * is a status. A neutral label that is not a status is a `Tag`, so a status can never fall back to one.
 */
export type BadgeVariant = Tone | "success" | "warning" | "destructive";

/** The tone each variant renders. */
export const BADGE_TONE: Readonly<Record<BadgeVariant, Tone>> = {
  ok: "ok",
  warn: "warn",
  down: "down",
  idle: "idle",
  busy: "busy",
  // The names the callers use today. New code uses the tone names.
  success: "ok",
  warning: "warn",
  destructive: "down",
};

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant: BadgeVariant;
}

/** A status: the pill, a dot plus the word, in the tone of the variant. */
function Badge({ className, variant, ...props }: BadgeProps) {
  return <StatusPill tone={BADGE_TONE[variant]} className={className} {...props} />;
}

/** A neutral label for a kind of thing (Primary, Protected, Legacy, Built in). It is not a status, so it has no tone and no variant. */
function Tag({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded-md border border-border px-1.5 py-0.5 text-label font-medium text-muted-2",
        className,
      )}
      {...props}
    />
  );
}

export { Badge, Tag };
