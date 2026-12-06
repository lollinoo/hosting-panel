import type { ReactNode } from "react";
import { hasContent } from "@/components/ui/has-content";

export interface PageHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** A status pill, shown beside the title. */
  status?: ReactNode;
  /** The page's buttons and links, on the right. They wrap under the title on a phone. */
  actions?: ReactNode;
}

/** The top of a page: its title (the page's one `h1`), an optional status beside it, a subtitle, and the actions. */
function PageHeader({ title, subtitle, status, actions }: PageHeaderProps) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-title font-semibold text-foreground">{title}</h1>
          {status}
        </div>
        {hasContent(subtitle) ? <p className="mt-1.5 max-w-[68ch] text-subtitle text-muted">{subtitle}</p> : null}
      </div>
      {hasContent(actions) ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export { PageHeader };
