"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AdminSiteTemplateDetailDto } from "@hosting-panel/contracts";
import { TemplateStatusLabel, templateStatusKeys } from "@/components/admin/site-template-list";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Facts } from "@/components/ui/facts";
import { FieldRow, FieldRowField } from "@/components/ui/field-row";
import { FOCUS_RING } from "@/components/ui/focus";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { siteChangeErrorMessage } from "@/lib/site-delete";
import { cn } from "@/lib/utils";

const BASE = "/api/admin/site-templates";

/** A built-in template is part of the product and an archived one is already gone from the catalog. */
export function canArchive(t: AdminSiteTemplateDetailDto): boolean {
  return !t.builtIn && t.archivedAt === null;
}

/** A template that is archived or no longer passes the checks stays so: "try again" would mislead, so these refusals say what is wrong. */
export function templateRefusalText(m: Messages, sent: { code: string; reason?: string }): string {
  if (sent.code === "RESOURCE_LOCKED" && sent.reason === "template_archived") return m.admin.templates.detail.archivedNotice;
  // The upgrade route answers RESOURCE_LOCKED; the enable and make-default PATCH answer VALIDATION_ERROR (field enabled).
  if ((sent.code === "RESOURCE_LOCKED" || sent.code === "VALIDATION_ERROR") && sent.reason === "template_invalid") return m.admin.templates.invalid;
  // The upgrade of a site whose delete was asked is refused for good, not for a moment (#322).
  return siteChangeErrorMessage(m, sent.code, sent.reason);
}

/** One template: its header (name, states, offer and new version), its details and archiving, and its versions (open, duplicate, make default). */
export function SiteTemplateDetail({ template, csrfToken }: { template: AdminSiteTemplateDetailDto; csrfToken: string }) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const t = m.admin.templates.detail;
  const col = m.admin.templates.col;
  const keys = useRef<Record<string, string>>({});
  const busyRef = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(template.name);
  const [description, setDescription] = useState(template.description ?? "");
  const [archiving, setArchiving] = useState(false);
  const archived = template.archivedAt !== null;
  const url = `${BASE}/${template.id}`;

  /** One change at a time; the page is read again afterwards so it always shows the server's truth. */
  async function run(action: string, method: string, body: unknown, done: string) {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(action);
    setNotice(null);
    const sent = await keyedSend(keys.current, csrfToken, action, method, url, body);
    busyRef.current = false;
    setBusy(null);
    if (!sent.ok) {
      setNotice({ ok: false, text: templateRefusalText(m, sent) });
      return false;
    }
    setNotice({ ok: true, text: done });
    router.refresh();
    return true;
  }

  async function saveDetails() {
    if (await run("details", "PATCH", { name: name.trim(), description: description.trim() || null }, t.saved)) setEditing(false);
  }

  function closeDetails() {
    if (busyRef.current) return;
    setEditing(false);
    setNotice(null);
  }

  async function archive() {
    await run("archive", "DELETE", undefined, t.archived);
    setArchiving(false);
  }

  const Edit = ACTION_ICON.edit;
  const Add = ACTION_ICON.add;
  const Copy = ACTION_ICON.copy;
  const ArchiveIcon = ACTION_ICON.archive;
  const OfferIcon = template.enabled ? ACTION_ICON.disable : ACTION_ICON.enable;
  const moduleName = (m.admin.templates.modules as Record<string, string>)[template.module] ?? template.module;
  const versionName = (number: number) => format(m.admin.templates.versionLabel, { version: number });
  const editHref = (versionId?: string) => `/admin/templates/${template.id}/edit${versionId ? `?version=${versionId}` : ""}`;
  const duplicateHref = (versionId?: string) => `/admin/templates/new?from=${template.id}${versionId ? `&version=${versionId}` : ""}`;

  return (
    <div className="space-y-6">
      <PageHeader
        title={template.name}
        subtitle={template.description}
        status={templateStatusKeys(template).map((key) => (
          <TemplateStatusLabel key={key} statusKey={key}>{m.admin.templates.status[key]}</TemplateStatusLabel>
        ))}
        actions={
          <>
            {!archived && (
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void run(`enabled:${!template.enabled}`, "PATCH", { enabled: !template.enabled }, t.saved)}
              >
                <OfferIcon />
                {template.enabled ? t.withdraw : t.enabledLabel}
              </Button>
            )}
            <Button asChild variant="outline">
              <Link href={duplicateHref()}>
                <Copy />
                {t.duplicate}
              </Link>
            </Button>
            {!archived && (
              <Button asChild>
                <Link href={editHref()}>
                  <Add />
                  {t.newVersion}
                </Link>
              </Button>
            )}
          </>
        }
      />

      {notice && (
        <Alert variant={notice.ok ? "ok" : "down"} role={notice.ok ? "status" : "alert"}>
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      )}
      {archived && (
        <Alert role="note">
          <AlertDescription>{t.archivedNotice}</AlertDescription>
        </Alert>
      )}

      <Panel
        title={t.detailsTitle}
        description={archived ? undefined : t.enabledHint}
        actions={
          archived ? undefined : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => { setName(template.name); setDescription(template.description ?? ""); setNotice(null); setEditing(true); }}
              >
                <Edit />
                {t.editDetailsButton}
              </Button>
              {canArchive(template) && (
                <Button type="button" variant="destructive" disabled={busy !== null} onClick={() => setArchiving(true)}>
                  <ArchiveIcon />
                  {t.archive}
                </Button>
              )}
            </>
          )
        }
      >
        {/* A built-in template says so too: the notice is a second sentence, so it is the body's first line (DESIGN.md, "Panel"). */}
        {template.builtIn && <p className="px-5 py-4 text-body text-muted">{t.builtInNotice}</p>}
        <div className={template.builtIn ? "border-t" : undefined}>
          <Facts
            items={[
              { label: m.admin.templates.editor.module, value: moduleName },
              { label: col.defaultVersion, value: versionName(template.defaultVersionNumber) },
              { label: col.versions, value: template.versionCount },
              { label: col.sites, value: template.siteCount },
            ]}
          />
        </div>
      </Panel>

      <Panel title={t.versionsTitle} description={format(t.sitesTotal, { count: template.siteCount })}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{col.version}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{col.created}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{col.sites}</TableHead>
              <TableHead className="w-12 text-right">
                <span className="sr-only">{col.actions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {template.versions.map((v) => {
              const isDefault = v.id === template.defaultVersionId;
              const name = versionName(v.versionNumber);
              return (
                <TableRow key={v.id}>
                  <TableCell className="font-medium">
                    <Link href={editHref(v.id)} className={cn("hover:underline", FOCUS_RING)}>{name}</Link>
                    {isDefault && <Tag className="ml-2">{t.default}</Tag>}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {/* Formatted in the browser's time zone, which the server's may not match. */}
                    <time dateTime={v.createdAt} suppressHydrationWarning>{new Date(v.createdAt).toLocaleString(locale)}</time>
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">{v.siteCount}</TableCell>
                  <TableCell className="w-12 text-right">
                    <RowActions label={format(t.actionsFor, { name })}>
                      <RowActionsItem icon={Edit} href={editHref(v.id)}>{t.open}</RowActionsItem>
                      {!isDefault && !archived && (
                        <RowActionsItem
                          icon={ACTION_ICON.apply}
                          disabled={busy !== null}
                          onSelect={() => void run(`default:${v.id}`, "PATCH", { defaultVersionId: v.id }, t.saved)}
                        >
                          {t.makeDefault}
                        </RowActionsItem>
                      )}
                      <RowActionsItem icon={Copy} href={duplicateHref(v.id)}>{t.duplicate}</RowActionsItem>
                    </RowActions>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Panel>

      <Dialog open={editing} onOpenChange={(open) => { if (!open) closeDetails(); }}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t.editDetails}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <FieldRow>
              <FieldRowField label={t.name} htmlFor="template-name">
                <Input id="template-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
              </FieldRowField>
            </FieldRow>
            <FieldRow>
              <FieldRowField label={t.description} htmlFor="template-description">
                <Textarea id="template-description" rows={3} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
              </FieldRowField>
            </FieldRow>
          </div>
          {/* The page notice is behind the modal: a refused save is shown and announced here. */}
          {notice && !notice.ok && (
            <Alert variant="down" role="alert">
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy !== null} onClick={closeDetails}>{t.cancel}</Button>
            <Button type="button" disabled={busy !== null || name.trim() === ""} onClick={() => void saveDetails()}>{t.save}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={archiving} onOpenChange={(open) => { if (!open && !busyRef.current) setArchiving(false); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{format(t.archiveTitle, { name: template.name })}</DialogTitle>
            <DialogDescription>{t.archiveBody}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setArchiving(false)}>{t.cancel}</Button>
            <Button type="button" variant="destructive" disabled={busy !== null} onClick={() => void archive()}>{t.archiveConfirm}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
