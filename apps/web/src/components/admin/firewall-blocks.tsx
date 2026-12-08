"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { FIREWALL_ADDRESS_MAX, FIREWALL_NOTE_MAX, type FirewallDto } from "@hosting-panel/contracts";
import { ConfirmRowCells } from "@/components/admin/confirm-row-cells";
import { FirewallStateBadge } from "@/components/admin/firewall-ports";
import { guardDialogClose } from "@/components/customer/file-dialogs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { firewallErrorText } from "@/lib/admin-firewall";
import { keyedSend } from "@/lib/keyed-send";

type Block = FirewallDto["blocks"][number] & { since: string };

/** Below `sm` a row keeps its address and its state; the note joins at `sm`, the date at `md`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

/** One blocked address: its note and date, its state as a pill, and the three dots whose one item lifts the block at once. */
export function BlockRow({ block: b, csrfToken, disabled }: { block: Block; csrfToken: string; disabled: boolean }) {
  const t = useMessages().admin.firewall.blocks;
  return (
    <TableRow>
      <TableCell className="font-mono text-caption">{b.address}</TableCell>
      <TableCell className={`${FROM_SM} break-words whitespace-normal`}>{b.note}</TableCell>
      <TableCell className={`${FROM_MD} text-right tabular-nums`} suppressHydrationWarning>{b.since}</TableCell>
      <ConfirmRowCells
        state={<FirewallStateBadge inForce={b.inForce} />}
        menuLabel={format(t.actionsFor, { address: b.address })}
        label={t.unblock}
        icon="unblock"
        disabled={disabled}
        csrfToken={csrfToken}
        name={`unblock:${b.id}`}
        url={`/api/admin/firewall/blocks/${b.id}`}
        method="DELETE"
        errors="firewall"
      />
    </TableRow>
  );
}

/** The block form with its confirmation, and the blocked addresses newest first with Unblock. */
export function FirewallBlocks({ blocks, csrfToken, disabled }: { blocks: Block[]; csrfToken: string; disabled: boolean }) {
  const m = useMessages();
  const t = m.admin.firewall.blocks;
  const router = useRouter();
  const keys = React.useRef<Record<string, string>>({});
  const busyRef = React.useRef(false);
  const [address, setAddress] = React.useState("");
  const [note, setNote] = React.useState("");
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function block() {
    busyRef.current = true;
    setBusy(true);
    const body = { address: address.trim(), note: note.trim() || null };
    const sent = await keyedSend(keys.current, csrfToken, `block:${body.address}:${body.note ?? ""}`, "POST", "/api/admin/firewall/blocks", body);
    busyRef.current = false;
    setBusy(false);
    setConfirming(false);
    if (!sent.ok) return setError(firewallErrorText(m, sent.code, sent.reason));
    setAddress("");
    setNote("");
    router.refresh();
  }

  return (
    <>
      <div className="space-y-4 p-5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          if (address.trim()) setConfirming(true);
        }}>
        <FieldRow>
          <FieldRowField label={t.address} htmlFor="firewall-block-address" help={t.introMore} helpId="firewall-block-address-hint">
            <Input id="firewall-block-address" name="address" value={address} onChange={(e) => setAddress(e.target.value)}
              maxLength={FIREWALL_ADDRESS_MAX} required disabled={disabled} autoComplete="off" spellCheck={false} aria-describedby="firewall-block-address-hint" />
          </FieldRowField>
          <FieldRowField label={format(t.note, { max: FIREWALL_NOTE_MAX })} htmlFor="firewall-block-note" help={t.noteHint} helpId="firewall-block-note-hint">
            <Input id="firewall-block-note" name="note" value={note} onChange={(e) => setNote(e.target.value)}
              maxLength={FIREWALL_NOTE_MAX} disabled={disabled} aria-describedby="firewall-block-note-hint" />
          </FieldRowField>
          <FieldRowActions>
            <Button type="submit" variant="destructive" disabled={disabled || busy}>{t.add}</Button>
          </FieldRowActions>
        </FieldRow>
      </form>
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Dialog open={confirming} onOpenChange={guardDialogClose(() => busyRef.current, setConfirming)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{format(t.confirmTitle, { address: address.trim() })}</DialogTitle>
            <DialogDescription>{format(t.confirmBody, { address: address.trim() })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirming(false)} disabled={busy}>{m.common.cancel}</Button>
            <Button type="button" variant="destructive" onClick={() => void block()} disabled={busy}>{t.confirm}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </div>
      {blocks.length === 0 ? (
        <div className="p-5">
          <EmptyState title={t.empty} />
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.colWhat}</TableHead>
              <TableHead className={FROM_SM}>{t.colNote}</TableHead>
              <TableHead className={`${FROM_MD} text-right`}>{t.colSince}</TableHead>
              <TableHead>{t.colState}</TableHead>
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t.colActions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {blocks.map((b) => (
              <BlockRow key={b.id} block={b} csrfToken={csrfToken} disabled={disabled} />
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}
