import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { hasContent } from "@/components/ui/has-content";

export interface LogViewProps {
  /** The accessible name of the screen: what these lines are ("Visits", "Errors"). */
  label: string;
  /**
   * One entry per line, in the order to show. A string is plain text; a node lets a caller dim a time stamp
   * (`<><time className="text-term-dim">…</time>text</>`). The text is never parsed: a colour code stays as written.
   */
  lines: readonly ReactNode[];
  /** The title bar's left side. The bar is drawn only when this or `meta` has content. */
  title?: ReactNode;
  /** The title bar's right side, in the dim colour: a count, a time. */
  meta?: ReactNode;
  /** Said in the dim colour when there is no line. */
  empty?: ReactNode;
  className?: string;
}

/**
 * Log output on the terminal's screen, read-only and with no session (DESIGN.md "LogView"). The colours are the terminal
 * palette and nothing else, so the frame is dark in both themes. The screen scrolls on its own and takes the keyboard
 * (`tabIndex`); the frame draws the one focus ring, inside its edge, as the terminal's does.
 */
function LogView({ label, lines, title, meta, empty, className }: LogViewProps) {
  const hasBar = hasContent(title) || hasContent(meta);
  return (
    <div
      className={cn(
        "scheme-dark overflow-hidden rounded-lg border border-term-border bg-term-ground font-mono text-[13px] leading-[1.55] text-term-text focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-term-4",
        className,
      )}
    >
      {hasBar ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-term-border bg-term-chrome px-3 py-2 text-[12.5px]">
          {hasContent(title) ? <span className="min-w-0 break-all">{title}</span> : null}
          <span className="grow" />
          {hasContent(meta) ? <span className="text-term-dim">{meta}</span> : null}
        </div>
      ) : null}
      <div
        tabIndex={0}
        role="region"
        aria-label={label}
        className="relative mx-px max-h-[min(24em,70vh)] overflow-auto bg-term-ground p-3 whitespace-pre-wrap break-all focus-visible:outline-none lg:max-h-[min(36em,70vh)]"
      >
        {lines.length === 0 ? (
          hasContent(empty) ? <p className="text-term-dim">{empty}</p> : null
        ) : (
          lines.map((line, i) => <div key={i}>{hasContent(line) ? line : " "}</div>)
        )}
      </div>
    </div>
  );
}

export { LogView };
