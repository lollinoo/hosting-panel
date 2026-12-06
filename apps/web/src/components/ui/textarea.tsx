import * as React from "react";
import { cn } from "@/lib/utils";
import { FIELD_FOCUS } from "@/components/ui/focus";

const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<"textarea">
>(({ className, ...props }, ref) => {
  return (
    <textarea
      className={cn(
        `flex min-h-[60px] w-full rounded-md border border-input bg-surface px-3 py-2 text-base text-foreground placeholder:text-muted-2 aria-invalid:border-down ${FIELD_FOCUS} disabled:cursor-not-allowed disabled:opacity-50 md:text-body`,
        className
      )}
      ref={ref}
      {...props}
    />
  );
});
Textarea.displayName = "Textarea";

export { Textarea };
