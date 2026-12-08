"use client";

import type { FirewallDto } from "@hosting-panel/contracts";
import { ConfirmRowCells } from "@/components/admin/confirm-row-cells";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** Whether a stored entry is applied on the server, in words. */
export function FirewallStateBadge({ inForce }: { inForce: boolean | null }) {
  const s = useMessages().admin.firewall.state;
  return inForce === null ? <StatusPill tone="warn">{s.unknown}</StatusPill>
    : inForce ? <StatusPill tone="ok">{s.inForce}</StatusPill>
    : <StatusPill tone="warn">{s.notInForce}</StatusPill>;
}

type Port = FirewallDto["ports"][number];

/**
 * One port of the safe list: its name and sentence, its state as a pill (open or closed, and under it whether the server applies
 * it, when it does not or is not known), and the three dots whose one item is the verb: "Open" sends at once, "Close" asks first.
 * The pill is the state and the item the action, so the item never says what the port is.
 */
export function PortRow({ port: p, csrfToken, disabled }: { port: Port; csrfToken: string; disabled: boolean }) {
  const t = useMessages().admin.firewall;
  const action = p.open ? "close" : "open";
  return (
    <TableRow>
      <TableCell className="whitespace-normal">{format(t.ports[p.name], { port: p.port })}</TableCell>
      <ConfirmRowCells
        state={
          <>
            <StatusPill tone={p.open ? "ok" : "idle"}>{p.open ? t.portsCard.open : t.portsCard.closed}</StatusPill>
            {p.inForce === true ? null : <FirewallStateBadge inForce={p.inForce} />}
          </>
        }
        menuLabel={format(t.portsCard.actionsFor, { port: p.port })}
        label={p.open ? t.portsCard.closeAction : t.portsCard.openAction}
        icon={p.open ? "disable" : "enable"}
        disabled={disabled}
        csrfToken={csrfToken}
        name={`port:${p.name}:${action}`}
        url={`/api/admin/firewall/ports/${p.name}/${action}`}
        errors="firewall"
        variant={p.open ? "destructive" : undefined}
        dialog={p.open ? { title: format(t.portsCard.closeTitle, { port: p.port }), body: format(t.portsCard.closeBody, { port: p.port }), confirm: t.portsCard.closeConfirm } : undefined}
      />
    </TableRow>
  );
}

/** The ports of the safe list, one row each. */
export function FirewallPorts({ ports, csrfToken, disabled }: { ports: FirewallDto["ports"]; csrfToken: string; disabled: boolean }) {
  const t = useMessages().admin.firewall.portsCard;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t.colPort}</TableHead>
          <TableHead>{t.colState}</TableHead>
          <TableHead className="w-12 text-right">
            <span className="sr-only">{t.colActions}</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {ports.map((p) => (
          <PortRow key={p.name} port={p} csrfToken={csrfToken} disabled={disabled} />
        ))}
      </TableBody>
    </Table>
  );
}
