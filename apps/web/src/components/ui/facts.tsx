import type { ReactNode } from "react";
import { hasContent } from "@/components/ui/has-content";

export interface Fact {
  label: string;
  value: ReactNode;
  /** One line under the value. */
  context?: ReactNode;
}

/** A row of key facts (a label, a value, one line of context), divided by soft rules. A column on a phone. */
function Facts({ items }: { items: readonly Fact[] }) {
  return (
    <dl className="flex flex-col divide-y divide-border-soft sm:flex-row sm:divide-x sm:divide-y-0">
      {items.map((item) => (
        <div key={item.label} className="min-w-0 flex-1 px-5 py-4">
          <dt className="text-label font-medium text-muted-2">{item.label}</dt>
          <dd className="mt-1 text-section font-semibold text-foreground">{item.value}</dd>
          {hasContent(item.context) ? <dd className="mt-0.5 text-caption text-muted">{item.context}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

export { Facts };
