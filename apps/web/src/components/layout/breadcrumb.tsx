"use client";

import Link from "@/components/customer/visit-path";
import { FOCUS_RING } from "@/components/ui/focus";
import { useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/** One step of the path to a page. `href` is null for a step that is not a page of its own. */
export type Crumb = { label: string; href: string | null };

/**
 * The path to the page, on the left of the top bar (DESIGN.md, "The shell"). The last item is the page the person is on: it is
 * the strongest, and on a phone it is the only one shown, because the others do not fit. Every label is cut with an ellipsis
 * when it is too long, inside a box that may shrink.
 */
export function Breadcrumb({ items }: { items: Crumb[] }) {
  const m = useMessages();
  return (
    <nav aria-label={m.shell.breadcrumb} className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1.5 text-body">
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <li key={`${index}-${item.label}`} className={cn("min-w-0 items-center gap-1.5", last ? "flex" : "hidden sm:flex")}>
              {item.href !== null ? (
                <Link
                  href={item.href}
                  title={item.label}
                  className={cn("truncate", FOCUS_RING, last ? "font-medium text-foreground hover:underline" : "text-muted-2 hover:text-foreground")}
                >
                  {item.label}
                </Link>
              ) : (
                <span aria-current={last ? "page" : undefined} title={item.label} className={cn("truncate", last ? "font-medium text-foreground" : "text-muted-2")}>
                  {item.label}
                </span>
              )}
              {last ? null : (
                <span aria-hidden="true" className="text-faint">
                  /
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
