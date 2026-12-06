import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A keyboard key, such as the Esc in a hint. */
function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border-strong bg-surface-2 px-1 font-mono text-label font-medium text-text-2",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export { Kbd };
