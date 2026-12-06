"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AdminAppStacksDto, AdminSiteDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, Tag } from "@/components/ui/badge";
import { APP_STACK_STATUS_TONE } from "@/components/app-stacks/app-stack-view";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ChangeOwnerDialog, type Customers } from "@/components/admin/change-owner-dialog";
import { DeleteSiteDialog, type ConfirmDelete } from "@/components/customer/delete-site-dialog";
import { UpgradeSiteTemplateDialog, upgradeTarget } from "@/components/admin/upgrade-site-template-dialog";
import { StatusPill } from "@/components/customer/status-pill";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { keyedSend } from "@/lib/keyed-send";
import { deleteErrorMessage, siteChangeErrorMessage } from "@/lib/site-delete";

/** The site's template has a newer default version and the site is in a state that can be redeployed. */
export function canUpgradeTemplate(s: AdminSiteDto): boolean {
  return upgradeTarget(s) !== null && (s.status === "ready" || s.status === "degraded");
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
  const [moving, setMoving] = React.useState<AdminSiteDto | null>(null);
  const [deleting, setDeleting] = React.useState<AdminSiteDto | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ error: boolean; text: string } | null>(null);
  const [upgrading, setUpgrading] = React.useState<AdminSiteDto | null>(null);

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

  if (sites.length === 0 && stacks.length === 0) return <p className="text-sm text-muted-foreground">{olderOnly ? t.olderEmpty : t.empty}</p>;

  return (
    <div className="space-y-3">
      {notice && (
        <Alert variant={notice.error ? "destructive" : "default"} role={notice.error ? "alert" : "status"}>
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.colName}</TableHead>
            <TableHead>{t.colKind}</TableHead>
            <TableHead>{t.colDomain}</TableHead>
            <TableHead>{t.colOwner}</TableHead>
            <TableHead>{t.colPhp}</TableHead>
            <TableHead>{t.colTemplate}</TableHead>
            <TableHead>{t.colStatus}</TableHead>
            <TableHead>{t.colActions}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sites.map((s) => (
            <TableRow key={s.id}>
              <TableCell className="font-medium">{s.name}</TableCell>
              <TableCell>{s.siteType === null ? "-" : ((m.admin.templates.modules as Record<string, string>)[s.siteType] ?? s.siteType)}</TableCell>
              <TableCell>{s.primaryDomain ?? "-"}</TableCell>
              <TableCell>{s.owner?.name ?? t.unassigned}</TableCell>
              <TableCell>{s.phpVersion ?? "-"}</TableCell>
              <TableCell>{s.template ? format(t.templateVersion, { name: s.template.templateName, version: s.template.versionNumber }) : "-"}</TableCell>
              <TableCell>
                <StatusPill status={s.status} labels={m.site.status} />
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => setMoving(s)}>
                    {t.changeOwner}
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => openSupport(s)}>
                    {t.support.open}
                  </Button>
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/admin/sites/${s.id}/domains`}>{t.domains}</Link>
                  </Button>
                  {(s.status === "ready" || s.status === "degraded") && (
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/admin/sites/${s.id}/terminal`} aria-label={format(m.admin.terminal.linkAria, { site: s.name })}>
                        {m.admin.terminal.linkLabel}
                      </Link>
                    </Button>
                  )}
                  {canUpgradeTemplate(s) && (
                    <Button type="button" size="sm" variant="outline" onClick={() => setUpgrading(s)}>
                      {t.upgrade}
                    </Button>
                  )}
                  {/* The API says whether a retry would be accepted; without it a degraded site is offered it, as before. */}
                  {(s.retryable ?? s.status === "degraded") && (
                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => retry(s)}>
                      {busy === s.id ? t.working : t.retry}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="destructive" onClick={() => setDeleting(s)}>
                    {t.delete}
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
          {stacks.map((s) => (
            <TableRow key={s.id}>
              <TableCell className="font-medium">{s.name}</TableCell>
              <TableCell>{s.templateName}</TableCell>
              <TableCell>{s.primaryHostname ?? "-"}</TableCell>
              <TableCell>{s.organizationName}</TableCell>
              <TableCell>{"-"}</TableCell>
              <TableCell>{format(t.templateVersion, { name: s.templateName, version: s.versionNumber })}</TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={APP_STACK_STATUS_TONE[s.status]}>{m.admin.appTemplates.stackStatus[s.status]}</Badge>
                  {s.olderSettings && <Tag>{t.olderBadge}</Tag>}
                </div>
              </TableCell>
              <TableCell>
                <Button asChild size="sm" variant="outline">
                  <Link href={`/admin/apps/${s.id}`} aria-label={format(m.admin.appStack.linkAria, { name: s.name })}>
                    {m.admin.appStack.linkLabel}
                  </Link>
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ChangeOwnerDialog site={moving} customers={customers} csrfToken={csrfToken} onClose={() => setMoving(null)} />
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
    </div>
  );
}
