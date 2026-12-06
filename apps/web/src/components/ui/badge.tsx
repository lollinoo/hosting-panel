import * as React from "react";
import { cn } from "@/lib/utils";
import { StatusPill, type Tone } from "@/components/ui/status-pill";

/** The tone names, the names the callers use today, and the three that are a neutral label and not a status. */
export type BadgeVariant = Tone | "success" | "warning" | "destructive" | "secondary" | "outline" | "default";

/** The variants that stand for a status, and the tone each one renders. The rest are a neutral label. */
export const BADGE_TONE: Readonly<Partial<Record<BadgeVariant, Tone>>> = {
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
  variant?: BadgeVariant | null;
}

function Badge({ className, variant, ...props }: BadgeProps) {
  const tone = variant ? BADGE_TONE[variant] : undefined;
  if (tone) return <StatusPill tone={tone} className={className} {...props} />;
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

export { Badge };
