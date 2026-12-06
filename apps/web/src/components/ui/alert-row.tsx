import type { ReactNode } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { ACTION_LINK } from "@/components/ui/panel";
import { StatusPill, type Tone } from "@/components/ui/status-pill";

export interface AlertRowProps {
  tone: Tone;
  /** The status word, such as "Attention". It comes from the caller, as a pill's word does. */
  status: string;
  /** The sentence: what is wrong. */
  children: ReactNode;
  /** The one link that says what to do. */
  action?: { href: string; label: string };
}

/** A row of an alert list: a status pill, one sentence, and a single "what to do" link on the right. */
function AlertRow({ tone, status, children, action }: AlertRowProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3">
      <StatusPill tone={tone}>{status}</StatusPill>
      <p className="min-w-0 flex-1 text-body text-foreground">{children}</p>
      {action ? (
        <Link href={action.href} className={cn(ACTION_LINK, "ml-auto")}>
          {action.label}
        </Link>
      ) : null}
    </div>
  );
}

export { AlertRow };
