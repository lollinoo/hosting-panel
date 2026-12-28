"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { UpdateOrganizationSiteLimitInputSchema, type AdminSitesListDto } from "@hosting-panel/contracts";
import { RenameDrawer } from "@/components/account/details-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CustomerAppLimitDialog, CustomerAppUsage } from "@/components/admin/customer-app-limit";
import { CustomerResourceLimitsDialog, CustomerResourceUsage, hasResourceQuota } from "@/components/admin/customer-resource-limits";
import { RemoveCustomerDialog } from "@/components/admin/remove-customer-dialog";
import { targetRow, useTargetId } from "@/components/layout/target-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

export type SiteLimitCustomer = AdminSitesListDto["customers"][number];

/** "3 di 5", or "3 (nessun limite)" without a limit. */
export function siteUsageText(t: Messages["admin"]["sites"]["customers"], used: number, max: number | null): string {
  return max === null ? format(t.usageUnlimited, { used }) : format(t.usage, { used, max });
}

/** The form's value as the request body wants it: "No limit" is null; what the contract would refuse is "invalid". */
export function parseSiteLimit(input: string, unlimited: boolean): number | null | "invalid" {
  if (unlimited) return null;
  const text = input.trim();
  const parsed = UpdateOrganizationSiteLimitInputSchema.safeParse({ maxSites: /^\d+$/.test(text) ? Number(text) : text });
  return parsed.success ? parsed.data.maxSites : "invalid";
}

/** What each customer may have and uses, with the editor of the limit; `applications` adds the limit of multi-service applications and the processor and memory maxima to each row. */
export function CustomerSiteLimits({
  customers,
  csrfToken,
  applications = false,
}: {
  customers: SiteLimitCustomer[];
  csrfToken: string;
  applications?: boolean;
}) {
  const m = useMessages();
  const t = m.admin.sites.customers;
  const router = useRouter();
  const target = useTargetId();
  const keys = useRef<Record<string, string>>({});
  const [editing, setEditing] = useState<SiteLimitCustomer | null>(null);
  const [unlimited, setUnlimited] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The other editors come after the site limit's own state: each is a dialog the menu opens.
  const [appLimit, setAppLimit] = useState<SiteLimitCustomer | null>(null);
  const [resources, setResources] = useState<SiteLimitCustomer | null>(null);
  const [removing, setRemoving] = useState<SiteLimitCustomer | null>(null);
  const [renaming, setRenaming] = useState<SiteLimitCustomer | null>(null);
  const renameTarget = customers.find((c) => c.organizationId === renaming?.organizationId);
  if (customers.length === 0) return null;

  const parsed = editing ? parseSiteLimit(value, unlimited) : null;

  function edit(c: SiteLimitCustomer) {
    setEditing(c);
    setUnlimited(c.maxSites === null);
    setValue(c.maxSites === null ? "" : String(c.maxSites));
    setError(null);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const maxSites = parseSiteLimit(value, unlimited);
    if (maxSites === "invalid") return setError(t.invalid);
    setBusy(true);
    setError(null);
    const orgId = editing.organizationId;
    const sent = await keyedSend(keys.current, csrfToken, `limit:${orgId}`, "PATCH", `/api/admin/organizations/${orgId}/site-limit`, { maxSites });
    setBusy(false);
    if (!sent.ok) return setError(errorMessage(m, sent.code));
    setEditing(null);
    router.refresh();
  }

  return (
    <Panel title={t.title} description={t.intro}>
      <div className="space-y-1 border-b px-5 py-3 text-caption text-muted">
        <p>{t.introMore}</p>
        {applications && <p>{t.appIntro}</p>}
        {applications && <p>{t.resourceIntro}</p>}
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colCustomer}</TableHead>
            <TableHead className="text-right">{t.colSites}</TableHead>
            {applications && <TableHead className="hidden text-right md:table-cell">{t.colApps}</TableHead>}
            {applications && <TableHead className="hidden lg:table-cell">{t.colResources}</TableHead>}
            <TableHead className="w-12 text-right">
              <span className="sr-only">{t.colActions}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {customers.map((c) => (
            <TableRow key={c.organizationId} {...targetRow(target, `customer-${c.organizationId}`)}>
              <TableCell>
                <div className="wrap-anywhere font-medium">{c.name}</div>
                <div className="wrap-anywhere text-caption text-muted-foreground">{c.ownerEmail}</div>
              </TableCell>
              <TableCell className="text-right tabular-nums">
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <span>{siteUsageText(t, c.siteCount, c.maxSites)}</span>
                  {c.maxSites !== null && c.siteCount >= c.maxSites && <Badge variant="warning">{t.full}</Badge>}
                </div>
              </TableCell>
              {applications && (
                <TableCell className="hidden text-right tabular-nums md:table-cell">
                  <CustomerAppUsage customer={c} />
                </TableCell>
              )}
              {applications && (
                <TableCell className="hidden tabular-nums lg:table-cell">
                  <CustomerResourceUsage customer={c} />
                </TableCell>
              )}
              <TableCell className="w-12 text-right">
                <RowActions label={format(t.actionsFor, { name: c.name })}>
                  <RowActionsItem icon={ACTION_ICON.limit} onSelect={() => edit(c)}>
                    {t.editSites}
                  </RowActionsItem>
                  {applications && (
                    <RowActionsItem icon={ACTION_ICON.limit} onSelect={() => setAppLimit(c)}>
                      {t.editApps}
                    </RowActionsItem>
                  )}
                  {applications && hasResourceQuota(c) && (
                    <RowActionsItem icon={ACTION_ICON.limit} onSelect={() => setResources(c)}>
                      {t.editResources}
                    </RowActionsItem>
                  )}
                  <RowActionsItem icon={ACTION_ICON.rename} onSelect={() => setRenaming(c)}>
                    {m.admin.users.details.rename}
                  </RowActionsItem>
                  <RowActionsItem icon={ACTION_ICON.open} href={`/admin/branding?orgId=${encodeURIComponent(c.organizationId)}`}>
                    {m.admin.nav.branding}
                  </RowActionsItem>
                  <RowActionsSeparator />
                  <RowActionsItem icon={ACTION_ICON.delete} tone="destructive" onSelect={() => setRemoving(c)}>
                    {m.admin.customerRemoval.action}
                  </RowActionsItem>
                </RowActions>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {applications && appLimit && <CustomerAppLimitDialog customer={appLimit} csrfToken={csrfToken} keys={keys} open onClose={() => setAppLimit(null)} />}
      {applications && resources && <CustomerResourceLimitsDialog customer={resources} csrfToken={csrfToken} keys={keys} open onClose={() => setResources(null)} />}
      {renameTarget && (
        <RenameDrawer orgId={renameTarget.organizationId} name={renameTarget.name} isAdmin csrfToken={csrfToken} onClose={() => setRenaming(null)} />
      )}
      {removing && <RemoveCustomerDialog customer={removing} csrfToken={csrfToken} keys={keys} open onOpenChange={(o) => !o && setRemoving(null)} />}

      <Dialog open={editing !== null} onOpenChange={(o) => !o && !busy && setEditing(null)}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <form onSubmit={save} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{format(t.editTitle, { name: editing?.name ?? "" })}</DialogTitle>
            </DialogHeader>
            <label className="flex items-center gap-2 text-body" htmlFor="site-limit-unlimited">
              <input id="site-limit-unlimited" type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} />
              {t.unlimitedLabel}
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="site-limit-max">{t.maxLabel}</Label>
              <Input
                id="site-limit-max"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={value}
                disabled={unlimited}
                onChange={(e) => setValue(e.target.value)}
              />
              {editing && typeof parsed === "number" && parsed < editing.siteCount && (
                <p role="status" className="text-body text-warn">
                  {format(t.belowUsage, { name: editing.name, used: editing.siteCount, max: parsed })}
                </p>
              )}
            </div>
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditing(null)} disabled={busy}>
                {t.cancel}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t.saving : t.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
