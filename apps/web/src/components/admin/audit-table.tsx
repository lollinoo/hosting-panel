"use client";

import * as React from "react";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LogView } from "@/components/ui/log-view";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { auditWord } from "@/lib/audit-text";
import type { AuditEventDto } from "@hosting-panel/contracts";

export interface AuditTableProps {
  initialEvents: AuditEventDto[];
}

/** A word first and the code or id under it, in the secondary type: the pattern of every record column (DESIGN.md "Record column"). */
function Words({ word, code }: { word: React.ReactNode; code?: string | null }) {
  return (
    <>
      <div className="text-foreground">{word}</div>
      {code ? <div className="break-all font-mono text-caption text-muted-foreground">{code}</div> : null}
    </>
  );
}

/** The outcome the API wrote beside a refused or failed attempt, which is written under the action's own code. Any other shape reads as none. */
function outcomeOf(e: AuditEventDto): "denied" | "failed" | null {
  const outcome = e.details && typeof e.details === "object" ? (e.details as Record<string, unknown>).outcome : undefined;
  return outcome === "denied" || outcome === "failed" ? outcome : null;
}
const outcomeTone = (e: AuditEventDto) => (outcomeOf(e) === "denied" ? "warn" : outcomeOf(e) === "failed" ? "down" : null);

export function AuditTable({ initialEvents }: AuditTableProps) {
  const m = useMessages();
  const t = m.admin.audit;
  const [open, setOpen] = React.useState<AuditEventDto | null>(null);

  if (initialEvents.length === 0) {
    return (
      <div className="p-5">
        <EmptyState title={t.empty} />
      </div>
    );
  }

  // A date is written in the browser's zone and the server's differs: the text is the one thing allowed to differ at hydration.
  const when = (iso: string) => (
    <time dateTime={iso} suppressHydrationWarning>
      {new Date(iso).toLocaleString(m.common.dateLocale)}
    </time>
  );
  const phrase = (code: string) => auditWord(t.actions, code);
  const actor = (e: AuditEventDto) => typeof e.details?.impersonatedUserId === "string" && e.actorType === "user" ? (
    <>
      <Words word={t.operator} code={e.actorId} />
      <Words word={t.asCustomer} code={e.details.impersonatedUserId} />
    </>
  ) : <Words word={auditWord(t.actorTypes, e.actorType)} code={e.actorId} />;
  const anyOrg = initialEvents.some((e) => e.organizationId);

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colAction}</TableHead>
            <TableHead className="hidden sm:table-cell">{t.colActor}</TableHead>
            {anyOrg && <TableHead className="hidden md:table-cell">{t.colOrg}</TableHead>}
            <TableHead className="hidden md:table-cell">{t.colTarget}</TableHead>
            <TableHead className="hidden text-right sm:table-cell">{t.colTime}</TableHead>
            <TableHead className="w-12 text-right">
              <span className="sr-only">{t.colActions}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {initialEvents.map((event) => (
            <TableRow key={event.id}>
              <TableCell>
                <Words
                  word={
                    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium">{phrase(event.action)}</span>
                      {outcomeTone(event) && <StatusPill tone={outcomeTone(event)!}>{t.outcomes[outcomeOf(event)!]}</StatusPill>}
                    </span>
                  }
                  code={event.action}
                />
                {typeof event.details?.impersonatedUserId === "string" && (
                  <div className="mt-1 text-caption sm:hidden">{actor(event)}</div>
                )}
                <div className="mt-1 text-caption text-muted-foreground tabular-nums sm:hidden">{when(event.timestamp)}</div>
              </TableCell>
              <TableCell className="hidden sm:table-cell">{actor(event)}</TableCell>
              {anyOrg && (
                <TableCell className="hidden md:table-cell">
                  {event.organizationId ? <span className="break-all font-mono">{event.organizationId}</span> : <span className="text-muted-foreground">{t.noOrg}</span>}
                </TableCell>
              )}
              <TableCell className="hidden md:table-cell">
                <Words word={auditWord(t.targets, event.targetType)} code={event.targetId} />
              </TableCell>
              <TableCell className="hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell">{when(event.timestamp)}</TableCell>
              <TableCell className="w-12 text-right">
                <RowActions label={format(t.actionsFor, { name: `${phrase(event.action)}, ${event.id}` })}>
                  <RowActionsItem icon={ACTION_ICON.details} onSelect={() => setOpen(event)}>
                    {t.showDetails}
                  </RowActionsItem>
                </RowActions>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <Dialog open={open !== null} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent className="sm:max-w-2xl" onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{open ? phrase(open.action) : ""}</DialogTitle>
            <DialogDescription>{open ? open.action : ""}</DialogDescription>
          </DialogHeader>
          {open && <LogView label={t.detailsLabel} lines={JSON.stringify(open.details, null, 2).split("\n")} />}
          <DialogFooter>
            <Button type="button" onClick={() => setOpen(null)}>
              {t.close}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
