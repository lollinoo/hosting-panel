import * as React from "react";
import { cn } from "@/lib/utils";

/** The five states a thing in the panel can be in. The accent never stands for one of them. */
export const TONES = ["ok", "warn", "down", "idle", "busy"] as const;
export type Tone = (typeof TONES)[number];

// Each class is written out in full, so Tailwind finds it in the source. The ground and the word take the tone's pair.
const GROUND: Record<Tone, string> = {
  ok: "bg-ok-bg text-ok",
  warn: "bg-warn-bg text-warn",
  down: "bg-down-bg text-down",
  idle: "bg-idle-bg text-idle",
  busy: "bg-busy-bg text-busy",
};

// A filled dot for a settled state. Busy is a ring instead, so it reads as "in progress" without relying on colour alone.
const DOT: Record<Tone, string> = {
  ok: "size-1.5 rounded-full bg-ok",
  warn: "size-1.5 rounded-full bg-warn",
  down: "size-1.5 rounded-full bg-down",
  idle: "size-1.5 rounded-full bg-idle",
  busy: "size-2 rounded-full border-[1.5px] border-busy",
};

export interface StatusPillProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone: Tone;
}

/** A dot plus a word, in one of five tones. The word comes from the caller; the dot is decoration. */
function StatusPill({ tone, className, children, ...props }: StatusPillProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-label font-medium",
        GROUND[tone],
        className,
      )}
      {...props}
      data-tone={tone}
    >
      <span aria-hidden="true" className={DOT[tone]} />
      {children}
    </span>
  );
}

export { StatusPill };
