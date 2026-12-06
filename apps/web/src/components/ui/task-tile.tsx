import type { ReactNode } from "react";
import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import { FOCUS_RING } from "@/components/ui/focus";
import { cn } from "@/lib/utils";

export interface TaskTileProps {
  href: string;
  icon: LucideIcon;
  title: ReactNode;
  /** One line saying what the task does. */
  description: ReactNode;
}

/** A link to a task: a bare icon in the accent, the task's name, and one line about it. A page shows three or four at most. */
function TaskTile({ href, icon: Icon, title, description }: TaskTileProps) {
  return (
    <Link
      href={href}
      className={cn(
        "flex items-start gap-3 rounded-lg border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-hover",
        FOCUS_RING,
      )}
    >
      <Icon aria-hidden="true" className="size-5 shrink-0 text-accent" />
      <span className="min-w-0">
        <span className="block text-body font-semibold text-foreground">{title}</span>
        <span className="block text-caption text-muted">{description}</span>
      </span>
    </Link>
  );
}

export { TaskTile };
