"use client";

import { useState } from "react";
import type { ChangeRequestDto, PendingEmailChangeDto } from "@hosting-panel/contracts";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Drawer } from "@/components/ui/drawer";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useLocale, useMessages } from "@/i18n/provider";
import { changeLabel, RequestDetails } from "./change-request";

const tones: Record<ChangeRequestDto["status"], Tone> = {
  verifying: "warn", pending: "warn", approved: "ok", rejected: "down", cancelled: "idle",
  expired: "idle", superseded: "idle", direct: "ok",
};

export function ChangeList({ requests, csrfToken, admin = false, queue = false, pending }: {
  requests: ChangeRequestDto[]; csrfToken: string; admin?: boolean; queue?: boolean; pending?: PendingEmailChangeDto | null;
}) {
  const m = useMessages();
  const r = m.account.requests;
  const locale = useLocale();
  const [selected, setSelected] = useState<string | null>(null);
  const request = requests.find((entry) => entry.id === selected);
  if (!requests.length) return <div className="p-5"><EmptyState title={queue ? r.queueEmpty : r.empty} /></div>;

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{r.field}</TableHead>
            <TableHead>{m.admin.users.colStatus}</TableHead>
            <TableHead className="w-12"><span className="sr-only">{m.admin.users.colActions}</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {requests.map((item) => {
            const field = changeLabel(m, item.field);
            const subject = item.organizationName ?? (admin ? item.userName ?? item.userId : null);
            const expires = !item.closedAt && item.expiresAt;
            return (
              <TableRow key={item.id}>
                <TableCell className="wrap-anywhere">
                  <div className="font-medium">{field}{subject && <> · {subject}</>}</div>
                  <LocalTime className="text-caption text-muted" iso={expires || item.closedAt || item.createdAt}
                    locale={locale} sentence={expires ? m.account.details.expires : undefined} />
                </TableCell>
                <TableCell><StatusPill tone={tones[item.status]}>{r.status[item.status]}</StatusPill></TableCell>
                <TableCell className="w-12 text-right">
                  <RowActions label={`${r.details} · ${field} · ${subject ?? ""} · ${item.id}`}>
                    <RowActionsItem icon={ACTION_ICON.open} onSelect={() => setSelected(item.id)}>{r.details}</RowActionsItem>
                  </RowActions>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {request && (
        <Drawer open onOpenChange={(open) => !open && setSelected(null)} title={changeLabel(m, request.field)} description={r.status[request.status]}>
          <RequestDetails key={request.id} request={request} csrfToken={csrfToken} admin={admin} pending={pending} onDone={() => setSelected(null)} />
        </Drawer>
      )}
    </>
  );
}
