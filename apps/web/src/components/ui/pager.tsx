import type { ReactNode } from "react";
import Link from "next/link";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";

export interface PagerProps {
  /** The accessible name of the navigation: "Activity log pages". */
  label: string;
  /** Where the reader is: "Page 3". */
  page: ReactNode;
  /** A step is drawn only when it has an address. */
  previous?: { href: string; label: string };
  next?: { href: string; label: string };
}

const Back = ACTION_ICON.back;
const Forward = ACTION_ICON.open;

/**
 * The paging of a list read page by page, under its table and inside the same panel: where the reader is on the left, the two
 * steps on the right, default-size outline buttons with an arrow each (DESIGN.md "Pager"). Its text lines up with the table's
 * first column.
 */
function Pager({ label, page, previous, next }: PagerProps) {
  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3">
      <span className="text-body text-muted tabular-nums">{page}</span>
      <div className="flex items-center gap-2">
        {previous && (
          <Button asChild variant="outline">
            <Link href={previous.href}>
              <Back aria-hidden />
              {previous.label}
            </Link>
          </Button>
        )}
        {next && (
          <Button asChild variant="outline">
            <Link href={next.href}>
              {next.label}
              <Forward aria-hidden />
            </Link>
          </Button>
        )}
      </div>
    </nav>
  );
}

export { Pager };
