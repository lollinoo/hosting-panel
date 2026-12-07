import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A line of controls above a list or a table: a search field, filters, a button. It wraps on a narrow screen. It has no
 * `toolbar` role, which would promise arrow-key moves between the controls; each control is a tab stop of its own. It sets
 * no height: every control inside is 34 px, and a small button never sits beside a field.
 */
export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex flex-wrap items-center gap-2", className)}>{children}</div>;
}
