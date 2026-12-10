import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Grouped surface container for Catalog + Drawer pages (DESIGN.md, "Catalog and drawer").
 * Renders a compact header bar with an h2 title, optional badge/description/actions,
 * and clean body content (typically a CatalogList or a Table).
 */
export function CatalogSection({
  title,
  description,
  badge,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("overflow-hidden rounded-lg border border-border bg-surface", className)}>
      <div className="flex flex-col gap-3 border-b border-border px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-section font-semibold text-foreground">{title}</h2>
            {badge}
          </div>
          {description ? <p className="mt-0.5 text-caption text-muted">{description}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2 sm:shrink-0">{actions}</div> : null}
      </div>
      <div className="[&_tr>:first-child]:pl-5 [&_tr>:last-child]:pr-5">{children}</div>
    </section>
  );
}

/** Vertical list of catalog rows separated by soft hairline dividers. */
export function CatalogList({ children, className }: { children: ReactNode; className?: string }) {
  return <ul className={cn("divide-y divide-border-soft", className)}>{children}</ul>;
}

/**
 * Single row inside a CatalogList: icon tile + title/status/summary on the left,
 * compact action controls on the right (opening a Drawer for detailed forms).
 */
export function CatalogRow({
  icon,
  highlighted = false,
  title,
  meta,
  summary,
  actions,
}: {
  icon: ReactNode;
  highlighted?: boolean;
  title: ReactNode;
  meta?: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-3.5">
        <div
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-lg",
            highlighted ? "bg-accent-soft text-accent" : "bg-surface-2 text-muted",
          )}
        >
          {icon}
        </div>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-body font-semibold text-foreground">{title}</h3>
            {meta}
          </div>
          {summary ? <div className="text-caption text-muted">{summary}</div> : null}
        </div>
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2 sm:shrink-0">{actions}</div> : null}
    </li>
  );
}

/** Compact KPI card used in a top summary strip above catalog sections. */
export function SummaryCard({
  label,
  children,
  action,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("rounded-lg border border-border bg-surface p-4", className)}>
      <p className="text-caption text-muted-2">{label}</p>
      {action ? (
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div className="min-w-0">{children}</div>
          <div className="shrink-0">{action}</div>
        </div>
      ) : (
        <div className="mt-1">{children}</div>
      )}
    </div>
  );
}
