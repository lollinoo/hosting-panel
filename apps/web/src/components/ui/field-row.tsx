import * as React from "react";
import { Label } from "@/components/ui/label";
import { hasContent } from "@/components/ui/has-content";
import { cn } from "@/lib/utils";

export interface FieldRowProps {
  /** `FieldRowField` for each field, then `FieldRowActions` for the button. */
  children: React.ReactNode;
  className?: string;
  /** The grid template of the row on `sm` and up, such as `"2fr 1fr auto"`. By default one `1fr` per field, then `auto` for the actions. */
  columns?: string;
}

export interface FieldRowFieldProps {
  label: React.ReactNode;
  /** The id of the control, which the caller sets on it: the label points at it. */
  htmlFor: string;
  help?: React.ReactNode;
  /** Takes the place of the help. */
  error?: React.ReactNode;
  /** The id of the help, for the control's `aria-describedby`. Default `${htmlFor}-help`. */
  helpId?: string;
  /** The id of the error, for the control's `aria-describedby`. Default `${htmlFor}-error`. */
  errorId?: string;
  /** The control: one element. */
  children: React.ReactNode;
}

/** The columns the children ask for when the caller gives no template: a `1fr` per field, and `auto` for the actions. */
function defaultColumns(children: React.ReactNode): string {
  const parts = React.Children.toArray(children).flatMap((child) =>
    !React.isValidElement(child) ? [] : child.type === FieldRowField ? ["1fr"] : child.type === FieldRowActions ? ["auto"] : [],
  );
  return parts.join(" ");
}

/**
 * Labelled fields and a button on one line. From `sm` the row has three grid rows (label, control, help) and each field
 * takes all three through a subgrid, so the controls and the button sit on one line whatever a field carries above or
 * below its control. Below `sm` it is one column: each field is a block, then the button.
 *
 * The space between label, control and help is margins, never a row gap: with no help anywhere the third row is empty
 * and a gap would still add space under the controls.
 */
export function FieldRow({ children, className, columns }: FieldRowProps) {
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-x-3 gap-y-3 sm:grid-cols-(--field-row-columns) sm:grid-rows-[auto_auto_auto] sm:gap-y-0",
        className,
      )}
      style={{ "--field-row-columns": columns ?? defaultColumns(children) } as React.CSSProperties}
    >
      {children}
    </div>
  );
}

/** One field of a `FieldRow`: the label above its control, and the help or the error under it. */
export function FieldRowField({ label, htmlFor, help, error, helpId, errorId, children }: FieldRowFieldProps) {
  return (
    <div className="flex min-w-0 flex-col sm:row-span-3 sm:grid sm:grid-rows-subgrid">
      <Label htmlFor={htmlFor} className="mb-1.5">
        {label}
      </Label>
      {children}
      {hasContent(error) ? (
        <p id={errorId ?? `${htmlFor}-error`} className="mt-1.5 text-caption text-down">
          {error}
        </p>
      ) : hasContent(help) ? (
        <p id={helpId ?? `${htmlFor}-help`} className="mt-1.5 text-caption text-muted">
          {help}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The button of a `FieldRow`, in the row of the controls so it lines up with them, and in the last column: a grid places
 * an item with a row of its own before the ones with none, so without a column it would take the first.
 */
export function FieldRowActions({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center sm:col-start-[-2] sm:row-start-2">{children}</div>;
}
