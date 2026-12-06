import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

// One string per tone: an edge at 30 % of the tone, the tone's own ground and the tone as the text, which the icon takes
// through `[&>svg]:text-current`. The legacy names below point at these same strings, so they cannot drift apart.
const OK = "border-ok/30 bg-ok-bg text-ok";
const WARN = "border-warn/30 bg-warn-bg text-warn";
const DOWN = "border-down/30 bg-down-bg text-down";
const IDLE = "border-idle/30 bg-idle-bg text-idle";

const alertVariants = cva(
  "relative w-full rounded-lg border px-4 py-3 text-body [&>svg+div]:translate-y-[-3px] [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:text-current [&>svg~*]:pl-7",
  {
    variants: {
      variant: {
        default: "border-border bg-surface text-foreground",
        ok: OK,
        warn: WARN,
        down: DOWN,
        idle: IDLE,
        // The names the callers use today. New code uses the tone names.
        destructive: DOWN,
        warning: WARN,
        info: IDLE,
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
);

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>
>(({ className, variant, ...props }, ref) => (
  <div
    ref={ref}
    role="alert"
    className={cn(alertVariants({ variant }), className)}
    {...props}
  />
));
Alert.displayName = "Alert";

const AlertTitle = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLHeadingElement>
>(({ className, ...props }, ref) => (
  <h5
    ref={ref}
    className={cn("mb-1 font-medium leading-none tracking-tight", className)}
    {...props}
  />
));
AlertTitle.displayName = "AlertTitle";

const AlertDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("text-body [&_p]:leading-relaxed", className)}
    {...props}
  />
));
AlertDescription.displayName = "AlertDescription";

export { Alert, AlertTitle, AlertDescription };
