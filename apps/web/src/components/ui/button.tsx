import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "@/components/ui/focus";

const buttonStyles = cva(
  `inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-body font-medium transition-colors ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0`,
  {
    variants: {
      variant: {
        default: "bg-accent text-on-accent hover:bg-accent/90",
        destructive: "bg-down text-on-down hover:bg-down/90",
        outline: "border border-border-strong bg-surface text-foreground hover:bg-hover",
        secondary: "bg-surface-2 text-foreground hover:bg-hover",
        ghost: "text-text-2 hover:bg-hover hover:text-foreground",
        link: "text-accent underline-offset-4 hover:underline",
      },
      size: {
        default: "h-8.5 px-3.5",
        sm: "h-7.5 px-2.5 text-caption",
        lg: "h-10 px-5",
        icon: "size-8.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

/**
 * The classes of a button. A small button sets `text-caption` after the base `text-body`, so the result goes through
 * `cn`, which keeps the last size. A link that borrows the look (`buttonVariants({ size: "sm" })`) gets the same result.
 */
const buttonVariants = (props?: Parameters<typeof buttonStyles>[0]) => cn(buttonStyles(props));

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonStyles> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot.Root : "button";
    return (
      <Comp
        className={buttonVariants({ variant, size, className })}
        ref={ref}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export { Button, buttonVariants };
