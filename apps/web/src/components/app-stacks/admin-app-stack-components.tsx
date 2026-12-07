"use client";

import { useRef, useState } from "react";
import { appStackEnqueueTarget, type AppStackComponentHealth, type AppStackStatus } from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { AdminAppStackRecreate } from "./admin-app-stack-recreate";
import { COMPONENT_HEALTH_TONE } from "./app-stack-view";

/**
 * The components of one customer's application for the server administrator: one row each, with a menu that opens the
 * component's terminal or, for a component that can write to its own files (ADR-0041), asks to create it again.
 */
export function AdminAppStackComponents({
  stackId,
  components,
  status,
  csrfToken,
}: {
  stackId: string;
  components: ReadonlyArray<{ key: string; health: AppStackComponentHealth; profile: string }>;
  status: AppStackStatus;
  csrfToken: string;
}) {
  const m = useMessages();
  const t = m.admin.appStack;
  const keys = useRef<Record<string, string>>({});
  const [recreating, setRecreating] = useState<string | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  const allowed = appStackEnqueueTarget("stack.recreate_component", status) !== null;

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colComponent}</TableHead>
            <TableHead>{t.colHealth}</TableHead>
            <TableHead className="w-12 text-right">
              <span className="sr-only">{t.colActions}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {components.map((c) => (
            <TableRow key={c.key}>
              <TableCell className="font-mono">{c.key}</TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone={COMPONENT_HEALTH_TONE[c.health]}>{m.apps.health[c.health]}</StatusPill>
                  {started === c.key && (
                    <span role="status" className="text-caption text-muted">
                      {t.recreate.started}
                    </span>
                  )}
                </div>
              </TableCell>
              <TableCell className="w-12 text-right">
                <RowActions label={format(t.actionsFor, { component: c.key })}>
                  <RowActionsItem icon={ACTION_ICON.terminal} href={`/admin/apps/${stackId}/terminal/${c.key}`}>
                    {t.terminalLink}
                  </RowActionsItem>
                  {/* Only a component that can write to its own files has anything to free (ADR-0041). */}
                  {c.profile === "standard" && (
                    <RowActionsItem icon={ACTION_ICON.restart} disabled={!allowed} onSelect={() => setRecreating(c.key)}>
                      {t.recreate.open}
                    </RowActionsItem>
                  )}
                </RowActions>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="border-t px-5 py-3 text-caption text-muted">{t.recreate.hint}</p>
      {recreating !== null && (
        <AdminAppStackRecreate
          stackId={stackId}
          componentKey={recreating}
          csrfToken={csrfToken}
          status={status}
          keys={keys}
          open
          onClose={() => setRecreating(null)}
          onStarted={() => setStarted(recreating)}
        />
      )}
    </>
  );
}
