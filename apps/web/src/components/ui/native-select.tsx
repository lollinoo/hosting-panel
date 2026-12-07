import * as React from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { FIELD_FOCUS } from "@/components/ui/focus";

export interface NativeSelectProps extends React.ComponentProps<"select"> {
  /** On the wrapper, where a width goes: `className` is for the select itself. */
  wrapperClassName?: string;
}

/**
 * A native `<select>` with the look of `Input`, for a short list in a form where the browser's own list is the right
 * control (the Radix `Select` is for a menu that needs the panel's look). The arrow is drawn here, so the browser's is
 * taken away; it takes no click, so a click on it opens the list.
 */
const NativeSelect = React.forwardRef<HTMLSelectElement, NativeSelectProps>(({ className, wrapperClassName, children, ...props }, ref) => {
  return (
    <div className={cn("relative", wrapperClassName)}>
      <select
        ref={ref}
        className={cn(
          `peer h-8.5 w-full appearance-none rounded-md border border-input bg-surface pl-3 pr-8 text-base text-foreground transition-colors aria-invalid:border-down ${FIELD_FOCUS} disabled:cursor-not-allowed disabled:opacity-50 md:text-body`,
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-2 peer-disabled:opacity-50"
      />
    </div>
  );
});
NativeSelect.displayName = "NativeSelect";

export { NativeSelect };
