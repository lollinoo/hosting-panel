"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AdminAppStacksDto, AdminSiteDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { APP_STACK_STATUS_TONE } from "@/components/app-stacks/app-stack-view";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { FOCUS_RING } from "@/components/ui/focus";
import { RowActions, RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";
import { StatusPill as Pill } from "@/components/ui/status-pill";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ChangeOwnerDialog, type Customers } from "@/components/admin/change-owner-dialog";
import { MoveSiteDialog } from "@/components/admin/site-availability-panel";
import { DeleteSiteDialog, type ConfirmDelete } from "@/components/customer/delete-site-dialog";
import { UpgradeSiteTemplateDialog, upgradeTarget } from "@/components/admin/upgrade-site-template-dialog";
import { StatusPill } from "@/components/customer/status-pill";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { keyedSend } from "@/lib/keyed-send";
import { deleteErrorMessage, siteChangeErrorMessage } from "@/lib/site-delete";

/** The site's template has a newer default version and the site is in a state that can be redeployed. */
export function canUpgradeTemplate(s: AdminSiteDto): boolean {
  return upgradeTarget(s) !== null && (s.status === "ready" || s.status === "degraded");
}

/** Below `sm` the table keeps the name, the status and the menu; the address and the owner join at `sm`, the kind at `md`, the template at `lg`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
const FROM_LG = "hidden lg:table-cell";

function HostPlacementCell({
  hostId,
  hostHostname,
  faultDomainName,
}: {
  hostId?: string;
  hostHostname?: string;
  faultDomainName?: string | null;
}) {
  return (
    <TableCell className={FROM_LG}>
      {hostHostname ? (
        <div>
          {hostId ? (
            <Link
              href={`/admin/hosts/${encodeURIComponent(hostId)}`}
              className={cn("font-mono text-table text-foreground hover:underline", FOCUS_RING)}
            >
              {hostHostname}
            </Link>
          ) : (
            <span className="font-mono text-table">{hostHostname}</span>
          )}
          {faultDomainName ? <p className="text-caption text-muted">{faultDomainName}</p> : null}
        </div>
      ) : (
        <span className="text-muted">{"-"}</span>
      )}
    </TableCell>
  );
}

export function SitesTable({
  sites,
  stacks = [],
  customers,
  csrfToken,
  olderOnly = false,
}: {
  sites: AdminSiteDto[];
  stacks?: AdminAppStacksDto["stacks"];
  customers: Customers;
  csrfToken: string;
  /** The list was asked for the applications with settings of an earlier release only (#172): an empty list says that, not "no applications". */
  olderOnly?: boolean;
}) {
  const m = useMessages();
  const t = m.admin.sites;
  const router = useRouter();
  const keys = React.useRef<Record<string, string>>({});
  const [relocating, setRelocating] = React.useState<AdminSiteDto | null>(null);
  const [deleting, setDeleting] = React.useState<AdminSiteDto | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ error: boolean; text: string } | null>(null);
  const [upgrading, setUpgrading] = React.useState<AdminSiteDto | null>(null);
  const [moving, setMoving] = React.useState<AdminSiteDto | null>(null);
  // Only a WordPress site has a PHP version: a column of dashes for the applications alone says nothing.
  const showPhp = sites.length > 0;
  // Only show the hosting server column when at least one site or application stack carries host placement metadata.
  const showHost = sites.some((s) => Boolean(s.hostHostname)) || stacks.some((s) => Boolean(s.hostHostname));
  // Only a WordPress row has a menu: an applications-only list has no column for it.
  const showMenu = sites.length > 0;

  async function retry(site: AdminSiteDto) {
    setBusy(site.id);
    setNotice(null);
    // Retrying a failed owner change re-issues it on the API side; the call is the same.
    const sent = await keyedSend(keys.current, csrfToken, `retry:${site.id}`, "POST", `/api/admin/sites/${site.id}/actions`, { action: "retry" });
    setBusy(null);
    setNotice(sent.ok ? { error: false, text: t.accepted } : { error: true, text: siteChangeErrorMessage(m, sent.code, sent.reason) });
    if (sent.ok) router.refresh();
  }

  async function openSupport(site: AdminSiteDto) {
    setBusy(site.id);
    setNotice(null);
    const res = await fetch(`/api/admin/sites/${site.id}/support-access`, { method: "POST", headers: { "X-CSRF-Token": csrfToken } }).catch(() => null);
    if (res?.ok) return window.location.assign(`/sites/${site.id}`);
    const body = (await res?.json().catch(() => null)) as { error?: { code?: string; details?: { reason?: string }[] } } | null;
    setBusy(null);
    setNotice({ error: true, text: errorMessage(m, refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason)) });
  }

  const confirmDelete: ConfirmDelete = async (confirmName) => {
    const site = deleting!;
    const sent = await keyedSend(keys.current, csrfToken, `delete:${site.id}:${confirmName}`, "DELETE", `/api/admin/sites/${site.id}`, { confirmName });
    if (!sent.ok) return deleteErrorMessage(m, sent.code, sent.reason);
    setDeleting(null);
    router.refresh();
    return null;
  };

  if (sites.length === 0 && stacks.length === 0) {
    return (
      <div className="p-4">
        <EmptyState
          title={olderOnly ? t.olderEmpty : t.empty}
          action={
            olderOnly ? undefined : (
              <Button asChild>
                <Link href="/admin/sites/new">
                  <ACTION_ICON.add aria-hidden />
                  {t.newApp}
                </Link>
              </Button>
            )
          }
        />
      </div>
    );
  }

  return (
    <>
      {notice && (
        <div className="border-b p-4">
          <Alert variant={notice.error ? "destructive" : "default"} role={notice.error ? "alert" : "status"}>
            <AlertDescription>{notice.text}</AlertDescription>
          </Alert>
        </div>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colName}</TableHead>
            <TableHead className={FROM_MD}>{t.colKind}</TableHead>
            <TableHead className={FROM_SM}>{t.colDomain}</TableHead>
            <TableHead className={FROM_SM}>{t.colOwner}</TableHead>
            {showHost && <TableHead className={FROM_LG}>{t.colHost}</TableHead>}
            {showPhp && <TableHead className={FROM_LG}>{t.colPhp}</TableHead>}
            <TableHead className={FROM_LG}>{t.colTemplate}</TableHead>
            <TableHead>{t.colStatus}</TableHead>
            {showMenu && (
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t.colActions}</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sites.map((s) => (
            <TableRow key={s.id}>
              <TableCell className="font-medium">{s.name}</TableCell>
              <TableCell className={FROM_MD}>{s.siteType === null ? "-" : ((m.admin.templates.modules as Record<string, string>)[s.siteType] ?? s.siteType)}</TableCell>
              <TableCell className={FROM_SM}>{s.primaryDomain ?? "-"}</TableCell>
              <TableCell className={FROM_SM}>{s.owner?.name ?? t.unassigned}</TableCell>
              {showHost && (
                <HostPlacementCell
                  hostId={s.hostId}
                  hostHostname={s.hostHostname}
                  faultDomainName={s.faultDomainName}
                />
              )}
              {showPhp && <TableCell className={FROM_LG}>{s.phpVersion ?? "-"}</TableCell>}
              <TableCell className={FROM_LG}>{s.template ? format(t.templateVersion, { name: s.template.templateName, version: s.template.versionNumber }) : "-"}</TableCell>
              <TableCell>
                <StatusPill status={s.status} labels={m.site.status} />
              </TableCell>
              {showMenu && (
              <TableCell className="w-12 text-right">
                <RowActions label={format(t.actionsFor, { name: s.name })}>
                  <RowActionsItem icon={ACTION_ICON.domain} href={`/admin/sites/${s.id}/domains`}>
                    {t.domains}
                  </RowActionsItem>
                  {(s.status === "ready" || s.status === "degraded") && (
                    <RowActionsItem icon={ACTION_ICON.terminal} href={`/admin/sites/${s.id}/terminal`}>
                      {m.admin.terminal.linkLabel}
                    </RowActionsItem>
                  )}
                  <RowActionsItem icon={ACTION_ICON.open} disabled={busy !== null} onSelect={() => openSupport(s)}>
                    {t.support.open}
                  </RowActionsItem>
                  <RowActionsItem icon={ACTION_ICON.owner} onSelect={() => setMoving(s)}>
                    {t.changeOwner}
                  </RowActionsItem>
                  {s.hostId && (s.status === "ready" || s.status === "degraded" || s.status === "stopped") && (
                    <RowActionsItem icon={ACTION_ICON.move} onSelect={() => setRelocating(s)}>
                      {t.move.button}
                    </RowActionsItem>
                  )}
                  {canUpgradeTemplate(s) && (
                    <RowActionsItem icon={ACTION_ICON.update} onSelect={() => setUpgrading(s)}>
                      {t.upgrade}
                    </RowActionsItem>
                  )}
                  {/* The API says whether a retry would be accepted; without it a degraded site is offered it, as before. */}
                  {(s.retryable ?? s.status === "degraded") && (
                    <RowActionsItem icon={ACTION_ICON.retry} disabled={busy !== null} onSelect={() => retry(s)}>
                      {busy === s.id ? t.working : t.retry}
                    </RowActionsItem>
                  )}
                  <RowActionsSeparator />
                  <RowActionsItem icon={ACTION_ICON.delete} tone="destructive" onSelect={() => setDeleting(s)}>
                    {t.delete}
                  </RowActionsItem>
                </RowActions>
              </TableCell>
              )}
            </TableRow>
          ))}
          {stacks.map((s) => (
            <TableRow key={s.id}>
              <TableCell>
                <Link
                  href={`/admin/apps/${s.id}`}
                  aria-label={format(m.admin.appStack.linkAria, { name: s.name })}
                  className={cn("font-medium text-foreground hover:underline", FOCUS_RING)}
                >
                  {s.name}
                </Link>
              </TableCell>
              <TableCell className={FROM_MD}>{s.templateName}</TableCell>
              <TableCell className={FROM_SM}>{s.primaryHostname ?? "-"}</TableCell>
              <TableCell className={FROM_SM}>{s.organizationName}</TableCell>
              {showHost && (
                <HostPlacementCell
                  hostId={s.hostId}
                  hostHostname={s.hostHostname}
                  faultDomainName={s.faultDomainName}
                />
              )}
              {showPhp && <TableCell className={FROM_LG}>{"-"}</TableCell>}
              <TableCell className={FROM_LG}>{format(t.templateVersion, { name: s.templateName, version: s.versionNumber })}</TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Pill tone={APP_STACK_STATUS_TONE[s.status]}>{m.admin.appTemplates.stackStatus[s.status]}</Pill>
                  {s.olderSettings && <Tag>{t.olderBadge}</Tag>}
                </div>
              </TableCell>
              {showMenu && <TableCell className="w-12" />}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ChangeOwnerDialog site={moving} customers={customers} csrfToken={csrfToken} onClose={() => setMoving(null)} />
      <MoveSiteDialog
        open={relocating !== null}
        onOpenChange={(next) => {
          if (!next) setRelocating(null);
        }}
        siteId={relocating?.id ?? ""}
        siteName={relocating?.name ?? ""}
        currentHostId={relocating?.hostId ?? null}
        csrfToken={csrfToken}
        m={m}
        onMoved={() => router.refresh()}
      />
      <UpgradeSiteTemplateDialog
        site={upgrading}
        csrfToken={csrfToken}
        onClose={() => setUpgrading(null)}
        onDone={(text) => {
          setNotice({ error: false, text });
          router.refresh();
        }}
      />
      <DeleteSiteDialog
        siteName={deleting?.name ?? ""}
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        onConfirm={confirmDelete}
      />
    </>
  );
}
