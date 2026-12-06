import { useId, type ReactNode } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "@/components/ui/focus";
import { hasContent } from "@/components/ui/has-content";

/** The look of the one link a panel, or a row inside it, offers. */
export const ACTION_LINK = cn("text-body font-medium text-accent hover:underline", FOCUS_RING);

export interface PanelProps {
  title: ReactNode;
  /** One line under the title. */
  description?: ReactNode;
  /** The one link on the right of the header. */
  link?: { href: string; label: string };
  children: ReactNode;
  className?: string;
}

/**
 * A section of a page: a header (title, one-line description, one link) over a body that holds a table, rows or facts.
 * The body has no padding of its own, so those reach the edges. A table in it sits its first and last cell 20 px from the
 * edge, where the header's text and the facts begin, so the columns line up with them.
 */
function Panel({ title, description, link, children, className }: PanelProps) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={cn("rounded-lg border bg-surface", className)}>
      <div className="flex items-start justify-between gap-4 border-b px-5 py-3.5">
        <div className="min-w-0">
          <h2 id={titleId} className="text-section font-semibold text-foreground">
            {title}
          </h2>
          {hasContent(description) ? <p className="text-caption text-muted">{description}</p> : null}
        </div>
        {link ? (
          <Link href={link.href} className={ACTION_LINK}>
            {link.label}
          </Link>
        ) : null}
      </div>
      <div className="[&_tr>:first-child]:pl-5 [&_tr>:last-child]:pr-5">{children}</div>
    </section>
  );
}

export { Panel };
