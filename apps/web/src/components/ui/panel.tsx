import { useId, type ReactNode } from "react";
import Link from "@/components/customer/visit-path";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "@/components/ui/focus";
import { hasContent } from "@/components/ui/has-content";

/** The look of the one link a panel, or a row inside it, offers. */
export const ACTION_LINK = cn("text-body font-medium text-accent hover:underline", FOCUS_RING);

export interface PanelProps {
  title: ReactNode;
  /** One line under the title. */
  description?: ReactNode;
  /**
   * Buttons on the right of the header, before the link: a 34 px button each, with its icon from `ACTION_ICON`. The
   * section's status pill may sit here too, and does not count. At most two buttons: a third goes in a `Toolbar` as the
   * first line of the body.
   */
  actions?: ReactNode;
  /** The one link on the right of the header. */
  link?: { href: string; label: string };
  /** The body. A panel with none is its header alone: no body, and no rule under the header. */
  children?: ReactNode;
  /** The level of the title's heading: 2 under the page's `h1`, 3 or 4 where the panel sits inside a section or a step that has a heading of its own. The look is the same at every level. */
  headingLevel?: 2 | 3 | 4;
  className?: string;
}

/**
 * A section of a page: a header (title, one-line description, actions, one link) over a body that holds a table, rows or facts.
 * The header is a column below `sm` (the actions under the title) and a row from `sm`: the title takes the room and the actions
 * stay on its right.
 * The body has no padding of its own, so those reach the edges. A table in it sits its first and last cell 20 px from the
 * edge, where the header's text and the facts begin, so the columns line up with them. With no children the panel is the
 * header alone, and the header takes no `border-b`, so it does not double the section's own bottom edge.
 */
function Panel({ title, description, actions, link, children, headingLevel = 2, className }: PanelProps) {
  const Heading = `h${headingLevel}` as const;
  const titleId = useId();
  const hasBody = hasContent(children);
  const linkNode = link ? (
    <Link href={link.href} className={cn(ACTION_LINK, "sm:shrink-0")}>
      {link.label}
    </Link>
  ) : null;
  return (
    <section aria-labelledby={titleId} className={cn("rounded-lg border bg-surface", className)}>
      <div className={cn("flex flex-col items-start gap-4 sm:flex-row", hasBody && "border-b", "px-5 py-3.5", hasContent(actions) && "sm:items-center")}>
        <div className="min-w-0 sm:flex-1">
          <Heading id={titleId} className="text-section font-semibold text-foreground">
            {title}
          </Heading>
          {hasContent(description) ? <p className="text-caption text-muted">{description}</p> : null}
        </div>
        {hasContent(actions) ? (
          <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
            {actions}
            {linkNode}
          </div>
        ) : (
          linkNode
        )}
      </div>
      {hasBody ? <div className="[&_tr>:first-child]:pl-5 [&_tr>:last-child]:pr-5">{children}</div> : null}
    </section>
  );
}

export { Panel };
