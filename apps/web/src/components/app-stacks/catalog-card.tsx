import type { ReactNode } from "react";
import Link from "next/link";
import { Tag } from "@/components/ui/badge";
import { FOCUS_RING } from "@/components/ui/focus";
import { cn } from "@/lib/utils";

/**
 * One thing a customer can create, as a card that is the link to its wizard or form: its name, a tag for its kind, one line about
 * it and the facts below. The card is the only action, so there is no button in it. `label` is the link's accessible name.
 */
export function CatalogCard({
  href,
  label,
  title,
  tag,
  description,
  facts,
}: {
  href: string;
  label: string;
  title: ReactNode;
  tag: ReactNode;
  description?: ReactNode;
  /** One line each, in the muted style. */
  facts?: readonly ReactNode[];
}) {
  return (
    <Link
      href={href}
      aria-label={label}
      className={cn(
        "flex h-full flex-col gap-1.5 rounded-lg border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-hover",
        FOCUS_RING,
      )}
    >
      <span className="flex items-start justify-between gap-3">
        <span className="min-w-0 text-body font-semibold text-foreground">{title}</span>
        <Tag className="shrink-0">{tag}</Tag>
      </span>
      {description ? <span className="block text-caption text-muted">{description}</span> : null}
      {facts && facts.length > 0 ? (
        <span className="mt-auto block space-y-0.5 pt-2 text-caption text-muted-2">
          {facts.map((fact, i) => (
            <span key={i} className="block">
              {fact}
            </span>
          ))}
        </span>
      ) : null}
    </Link>
  );
}
