"use client";

import type { ReactNode } from "react";
import { useConfirmAction, type ConfirmActionOptions } from "@/components/admin/confirm-action";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { TableCell } from "@/components/ui/table";

export type ConfirmRowCellsProps = ConfirmActionOptions & {
  /** What the state cell shows before the progress line: the row's status pill. */
  state: ReactNode;
  /** The three dots' accessible name, built by the caller: "Actions for sftp". */
  menuLabel: string;
  /** The menu item's label. */
  label: string;
  /** The verb's icon, by its key: the table's page is a server component, which cannot hand a component to this one. */
  icon: keyof typeof ACTION_ICON;
  disabled?: boolean;
};

/**
 * The last two cells of a table row whose one action asks for a confirmation (the row recipe of DESIGN.md): the state cell,
 * with the pill and under it the progress or error line of the action, and the actions cell, with the three dots whose one
 * item starts the action and the dialog after the menu. The item is held while the action sends and while the operation it
 * started is followed, as the button of `ConfirmAction` is. The cells are the table's own `TableCell`s, so put this where two
 * cells go and give the rows that have no action the same two cells.
 */
export function ConfirmRowCells({ state, menuLabel, label, icon, disabled, ...options }: ConfirmRowCellsProps) {
  const { start, busy, dialog, status } = useConfirmAction(options);
  return (
    <>
      <TableCell>
        {/* An empty status line takes no room, so a row at rest is as tall as one that has no action. */}
        <div className="flex flex-col items-start [&>p:not(:empty)]:mt-1">
          {state}
          {status}
        </div>
      </TableCell>
      <TableCell className="w-12 text-right">
        <RowActions label={menuLabel}>
          <RowActionsItem icon={ACTION_ICON[icon]} onSelect={start} disabled={disabled || busy}>
            {label}
          </RowActionsItem>
        </RowActions>
        {dialog}
      </TableCell>
    </>
  );
}
