import type { ReactNode } from "react";
import { CircleAlert, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/** The block an empty and an error state share: centred, on the surface, with room around it. */
const BLOCK = "flex flex-col items-center gap-1 rounded-lg border bg-surface px-6 py-10 text-center";

/** The round chip above the title that holds the icon. */
const CHIP = "mb-2 flex size-9 items-center justify-center rounded-full";

interface StateBlockProps {
  /** The root's own classes, on top of the shared block. */
  className?: string;
  role?: "alert";
  /** The chip's tone, and the icon in it. No icon, no chip. */
  chip?: { tone: string; icon: LucideIcon };
  title: ReactNode;
  /** The title is the page's `h1`: for a block that is the whole page. */
  heading?: boolean;
  body?: ReactNode;
  action?: ReactNode;
}

/**
 * The one pattern behind an empty and an error state. The title is a paragraph, not a heading: a state sits inside a panel
 * or a page whose heading level it cannot know. A block that is the whole page passes `heading` and its title is the `h1`.
 */
function StateBlock({ className, role, chip, title, heading, body, action }: StateBlockProps) {
  return (
    <div role={role} className={cn(BLOCK, className)}>
      {chip ? (
        <span className={cn(CHIP, chip.tone)}>
          <chip.icon aria-hidden="true" className="size-4" />
        </span>
      ) : null}
      {heading ? (
        <h1 className="text-section font-semibold text-foreground">{title}</h1>
      ) : (
        <p className="text-section font-semibold text-foreground">{title}</p>
      )}
      {body ? <p className="max-w-prose text-body text-muted">{body}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

export interface EmptyStateProps {
  /** What is missing, as a statement ("No sites yet"). */
  title: ReactNode;
  /** One or two sentences on what it is for or how to fill it. */
  body?: ReactNode;
  /** A glyph above the title, in a quiet chip. Without one there is no chip. */
  icon?: LucideIcon;
  /** The one action that fills the gap, usually a button or a link. */
  action?: ReactNode;
}

/** A list, a table or a panel with nothing in it yet: says what is missing and offers the one action that fills it. */
function EmptyState({ title, body, icon, action }: EmptyStateProps) {
  return (
    <StateBlock
      className="border-dashed"
      chip={icon ? { tone: "bg-idle-bg text-idle", icon } : undefined}
      title={title}
      body={body}
      action={action}
    />
  );
}

export interface LoadingStateProps {
  /** What is loading, for the eye and for a screen reader ("Loading sites"). */
  label: string;
}

/** Data on its way: a busy ring and a word, so the area is never blank. It is a status, not a box. */
function LoadingState({ label }: LoadingStateProps) {
  return (
    <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 px-6 py-10 text-body text-muted">
      <span
        aria-hidden="true"
        className="size-3.5 animate-spin rounded-full border-2 border-busy border-t-transparent motion-reduce:animate-none"
      />
      {label}
    </div>
  );
}

export interface ErrorStateProps {
  /** What failed. */
  title: ReactNode;
  /** The title is the page's `h1`: for an error that is the whole page, such as a not-found page. */
  heading?: boolean;
  /** What to do about it. */
  body: ReactNode;
  /** A way to act on it, such as a retry. */
  action?: ReactNode;
}

/** Something that could not be loaded or done: says what failed and what to do, and is announced as an alert. */
function ErrorState({ title, heading, body, action }: ErrorStateProps) {
  return (
    <StateBlock role="alert" chip={{ tone: "bg-down-bg text-down", icon: CircleAlert }} title={title} heading={heading} body={body} action={action} />
  );
}

export { EmptyState, LoadingState, ErrorState };
