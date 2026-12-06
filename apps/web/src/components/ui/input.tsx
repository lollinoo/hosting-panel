import * as React from "react";
import { cn } from "@/lib/utils";
import { FIELD_FOCUS } from "@/components/ui/focus";

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          `flex h-8.5 w-full rounded-md border border-input bg-surface px-3 py-1 text-base text-foreground transition-colors file:border-0 file:bg-transparent file:text-body file:font-medium file:text-foreground placeholder:text-muted-2 aria-invalid:border-down ${FIELD_FOCUS} disabled:cursor-not-allowed disabled:opacity-50 md:text-body`,
          className
        )}
        ref={ref}
        {...props}
      />
    );
  }
);
Input.displayName = "Input";

export { Input };
