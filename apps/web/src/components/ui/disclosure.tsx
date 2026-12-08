import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "@/components/ui/focus";

export interface DisclosureProps {
  /** What the person reads before opening it: a few words, or a node. */
  summary: ReactNode;
  children: ReactNode;
  /** Opens it when the page is first drawn. Closed otherwise. */
  defaultOpen?: boolean;
  className?: string;
}

/**
 * The part of a text that only some people need: a summary with a chevron, and the rest under it. A native
 * `<details>`, so the browser gives it its own keyboard and screen-reader behaviour and it works without a script.
 */
function Disclosure({ summary, children, defaultOpen = false, className }: DisclosureProps) {
  return (
    <details open={defaultOpen || undefined} className={cn("group", className)}>
      <summary
        className={cn(
          "inline-flex cursor-pointer list-none items-center gap-1.5 rounded-sm text-body font-medium text-foreground [&::-webkit-details-marker]:hidden",
          FOCUS_RING,
        )}
      >
        <ChevronRight
          aria-hidden="true"
          className="size-4 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        {summary}
      </summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

export { Disclosure };
