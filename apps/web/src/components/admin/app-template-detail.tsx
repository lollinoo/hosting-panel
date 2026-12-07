"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_SLUG_PATTERN,
  isBuiltInAppTemplateSlug,
  type AdminAppTemplateDetailDto,
  type AdminAppTemplateUsageDto,
} from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, Tag } from "@/components/ui/badge";
import { APP_TEMPLATE_STATE_TONE } from "@/components/admin/app-template-list";
import { APP_STACK_STATUS_TONE } from "@/components/app-stacks/app-stack-view";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Facts } from "@/components/ui/facts";
import { FieldRow, FieldRowField } from "@/components/ui/field-row";
import { FOCUS_RING } from "@/components/ui/focus";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { cn } from "@/lib/utils";
import { appTemplateRefusalText, isStoredVersionRefusal } from "@/components/admin/app-template-text";

/** A built-in template is part of the product and an archived one is already gone from the catalog. */
export function canArchiveAppTemplate(t: Pick<AdminAppTemplateDetailDto, "archivedAt" | "builtIn">): boolean {
  return t.archivedAt === null && !t.builtIn;
}

/** The known categories in catalog order; a stored unknown one comes first, shown raw, so saving keeps it. */
export function appTemplateCategoryOptions(m: Messages, current: string): { value: string; label: string }[] {
  const known = Object.entries(m.admin.appTemplates.category).map(([value, label]) => ({ value, label }));
  return known.some((o) => o.value === current) ? known : [{ value: current, label: current }, ...known];
}

/** One application template: its header (name, states, offer and edit content), its details and archiving, its versions (new from, make default) and its installations. */
export function AppTemplateDetail({ template, usage, csrfToken }: {
  template: AdminAppTemplateDetailDto;
  usage: AdminAppTemplateUsageDto | null;
  csrfToken: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const t = m.admin.appTemplates;
  const keys = useRef<Record<string, string>>({});
  const busyRef = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  // `ofDefault`: the refusal is about the stored default version; the sentence and link name the default the page holds when shown.
  const [notice, setNotice] = useState<{ ok: boolean; text: string; link?: { href: string; text: string }; ofDefault?: boolean } | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(template.name);
  const [description, setDescription] = useState(template.description ?? "");
  const [category, setCategory] = useState(template.category);
  const [slug, setSlug] = useState(template.slug); // declared last: the other states keep their places
  // A built-in template keeps its slug (the seed looks for it): no field. The form and the server agree on a built-in's slug through the contracts helper.
  const slugEditable = !template.builtIn;
  const slugChanged = slugEditable && slug !== template.slug;
  const slugReserved = slugChanged && isBuiltInAppTemplateSlug(slug);
  const slugInvalid = slugReserved || (slugChanged && !APP_TEMPLATE_SLUG_PATTERN.test(slug));
  const archived = template.archivedAt !== null;
  const showBuiltIn = template.builtIn && !archived;
  // An archived template keeps everything but its slug (the server refuses the rest): the dialog offers that field alone, to free the slug a built-in needs.
  const slugOnly = archived && slugEditable;
  const heldDefault = template.versions.find((v) => v.id === template.defaultVersionId);
  // The notice of a stored default that no longer passes follows the page: after the refresh it names the default now held.
  const shown = notice?.ofDefault && heldDefault ? storedVersionNotice(heldDefault) : notice;
  const url = `/api/admin/app-templates/${encodeURIComponent(template.id)}`;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  /** The refusal of a stored version that no longer passes: names it and leads to its page, where the issues are listed. */
  function storedVersionNotice(v: { id: string; versionNumber: number }) {
    return {
      ok: false,
      text: format(t.detail.versionInvalid, { n: v.versionNumber }),
      link: {
        href: `/admin/templates/apps/${encodeURIComponent(template.id)}/edit?version=${encodeURIComponent(v.id)}`,
        text: format(t.detail.versionInvalidOpen, { n: v.versionNumber }),
      },
    };
  }

  /**
   * One change at a time; the page is read again afterwards so it always shows the server's truth. `checked` is what
   * the server checks again for this change: the id of the version made default, or `null` for the default it has
   * stored (offering). A refusal at a version that no longer passes names it and leads to it. The stored default may
   * differ from the one this page holds, so then the page is read again and the notice names the default it holds
   * when it is shown.
   */
  async function run(action: string, method: string, target: string, body: unknown, done: string, checked?: string | null) {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(action);
    setNotice(null);
    const sent = await keyedSend(keys.current, csrfToken, action, method, target, body);
    busyRef.current = false;
    setBusy(null);
    if (!sent.ok) {
      const text = appTemplateRefusalText(m, sent.code, sent.reason);
      if (checked === null && isStoredVersionRefusal(sent)) {
        setNotice({ ok: false, text, ofDefault: true });
        router.refresh();
        return false;
      }
      const refused = checked ? template.versions.find((v) => v.id === checked) : undefined;
      setNotice(refused && isStoredVersionRefusal(sent) ? storedVersionNotice(refused) : { ok: false, text });
      return false;
    }
    setNotice({ ok: true, text: done });
    router.refresh();
    return true;
  }

  async function saveDetails() {
    // The server accepts no control character: pasted line breaks and tabs become one space.
    const oneLine = (text: string) => text.replace(/\p{Cc}+/gu, " ").trim();
    const body = slugOnly
      ? { slug }
      : { name: oneLine(name), description: oneLine(description) || null, category, ...(slugChanged ? { slug } : {}) };
    if (await run("details", "PATCH", url, body, t.detail.saved)) setEditing(false);
  }

  function openDetails() {
    setName(template.name);
    setDescription(template.description ?? "");
    setCategory(template.category);
    setSlug(template.slug);
    setNotice(null);
    setEditing(true);
  }

  function closeDetails() {
    if (busyRef.current) return;
    setEditing(false);
    setNotice(null);
  }

  async function archive() {
    await run("archive", "POST", `${url}/archive`, {}, t.detail.archived);
    setArchiving(false);
  }

  const Edit = ACTION_ICON.edit;
  const ArchiveIcon = ACTION_ICON.archive;
  const OfferIcon = template.enabled ? ACTION_ICON.disable : ACTION_ICON.enable;
  const categories: Record<string, string> = t.category;
  const versionName = (n: number) => format(t.versionLabel, { n });
  const editHref = (versionId?: string) =>
    `/admin/templates/apps/${encodeURIComponent(template.id)}/edit${versionId ? `?version=${encodeURIComponent(versionId)}` : ""}`;

  return (
    <div className="space-y-6">
      <PageHeader
        title={template.name}
        subtitle={template.description}
        status={
          <>
            <Badge variant={APP_TEMPLATE_STATE_TONE[template.state]}>{t.state[template.state]}</Badge>
            {template.builtIn && <Tag>{t.builtIn}</Tag>}
          </>
        }
        actions={
          archived ? undefined : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={template.defaultVersionId === null || busy !== null}
                // Only offering checks the default version again; taking the offer back checks nothing.
                onClick={() => void run(`enabled:${!template.enabled}`, "PATCH", url, { enabled: !template.enabled }, t.detail.saved, template.enabled ? undefined : null)}
              >
                <OfferIcon />
                {template.enabled ? t.detail.withdraw : t.detail.offer}
              </Button>
              <Button asChild>
                <Link href={editHref()}>
                  <Edit />
                  {t.detail.editContent}
                </Link>
              </Button>
            </>
          )
        }
      />

      {busy !== null ? (
        <p role="status" className="text-caption text-muted">{t.detail.working}</p>
      ) : (
        shown && (
          <Alert variant={shown.ok ? "ok" : "down"} role={shown.ok ? "status" : "alert"}>
            <AlertDescription>
              {shown.text}
              {shown.link && (
                <>
                  {" "}
                  <Link href={shown.link.href} className="font-medium underline">{shown.link.text}</Link>
                </>
              )}
            </AlertDescription>
          </Alert>
        )
      )}
      {archived && (
        <Alert role="note">
          <AlertDescription>{m.admin.templates.detail.archivedNotice}</AlertDescription>
        </Alert>
      )}

      <Panel
        title={m.admin.templates.detail.detailsTitle}
        description={archived ? undefined : t.detail.enabledHint}
        actions={
          archived ? (
            slugOnly ? (
              <Button type="button" variant="outline" disabled={busy !== null} onClick={openDetails}>
                <Edit />
                {t.detail.editSlug}
              </Button>
            ) : undefined
          ) : (
            <>
              <Button type="button" variant="outline" disabled={busy !== null} onClick={openDetails}>
                <Edit />
                {t.detail.editDetailsButton}
              </Button>
              {canArchiveAppTemplate(template) && (
                <Button type="button" variant="destructive" disabled={busy !== null} onClick={() => setArchiving(true)}>
                  <ArchiveIcon />
                  {t.detail.archive}
                </Button>
              )}
            </>
          )
        }
      >
        {/* A built-in template says so too: the notice is a second sentence, so it is the body's first line (DESIGN.md, "Panel"). */}
        {showBuiltIn && <p className="px-5 py-4 text-body text-muted">{m.admin.templates.detail.builtInNotice}</p>}
        <div className={showBuiltIn ? "border-t" : undefined}>
          <Facts
            items={[
              { label: t.detail.slug, value: <span className="font-mono">{template.slug}</span> },
              { label: t.col.category, value: Object.hasOwn(categories, template.category) ? categories[template.category] : template.category },
              { label: t.col.version, value: template.defaultVersionNumber === null ? t.noVersion : versionName(template.defaultVersionNumber) },
              { label: t.col.installations, value: template.installations },
            ]}
          />
        </div>
      </Panel>

      <Panel title={t.detail.versions} description={archived ? undefined : t.detail.editContentHint}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{m.admin.templates.col.version}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{t.detail.createdAt}</TableHead>
              <TableHead className="hidden text-right sm:table-cell">{t.col.installations}</TableHead>
              <TableHead className="w-12 text-right">
                <span className="sr-only">{m.admin.templates.col.actions}</span>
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
                    {isDefault && <Tag className="ml-2">{t.detail.isDefault}</Tag>}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {/* Formatted in the browser's time zone, which the server's may not match. */}
                    <time dateTime={v.createdAt} suppressHydrationWarning>{date.format(new Date(v.createdAt))}</time>
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">{v.installations}</TableCell>
                  <TableCell className="w-12 text-right">
                    <RowActions label={format(m.admin.templates.detail.actionsFor, { name })}>
                      <RowActionsItem icon={ACTION_ICON.add} href={editHref(v.id)}>{t.detail.newFrom}</RowActionsItem>
                      {!isDefault && !archived && (
                        <RowActionsItem
                          icon={ACTION_ICON.apply}
                          disabled={busy !== null}
                          onSelect={() => void run(`default:${v.id}`, "PATCH", url, { defaultVersionId: v.id }, t.detail.saved, v.id)}
                        >
                          {t.detail.makeDefault}
                        </RowActionsItem>
                      )}
                    </RowActions>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Panel>

      <Panel title={t.detail.usage} description={usage?.truncated ? t.detail.usageTruncated : undefined}>
        {usage === null ? (
          <div className="p-5">
            <ErrorState title={t.detail.usageError} body={m.shell.loadErrorBody} />
          </div>
        ) : usage.stacks.length === 0 ? (
          <div className="p-5">
            <EmptyState title={t.detail.usageEmpty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.col.name}</TableHead>
                <TableHead className="hidden sm:table-cell">{t.detail.usageCustomer}</TableHead>
                <TableHead className="hidden md:table-cell">{t.col.version}</TableHead>
                <TableHead>{t.col.state}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {usage.stacks.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-medium">
                    <Link href={`/admin/apps/${encodeURIComponent(s.id)}`} className={cn("hover:underline", FOCUS_RING)}>{s.name}</Link>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">{s.organizationName}</TableCell>
                  <TableCell className="hidden md:table-cell">{versionName(s.versionNumber)}</TableCell>
                  <TableCell><Badge variant={APP_STACK_STATUS_TONE[s.status]}>{t.stackStatus[s.status]}</Badge></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Dialog open={editing} onOpenChange={(open) => { if (!open) closeDetails(); }}>
        <DialogContent aria-describedby="app-template-details-hint">
          <DialogHeader>
            <DialogTitle>{slugOnly ? t.detail.editSlug : t.detail.editDetails}</DialogTitle>
            <DialogDescription id="app-template-details-hint">{slugOnly ? t.detail.slugOnlyHint : t.detail.detailsHint}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {!slugOnly && (
              <>
                <FieldRow>
                  <FieldRowField label={t.col.name} htmlFor="app-template-name">
                    <Input id="app-template-name" value={name} maxLength={APP_TEMPLATE_LIMITS.stackName} onChange={(e) => setName(e.target.value)} />
                  </FieldRowField>
                </FieldRow>
                <FieldRow>
                  <FieldRowField label={m.admin.templates.detail.description} htmlFor="app-template-description">
                    <Textarea id="app-template-description" rows={3} value={description} maxLength={APP_TEMPLATE_LIMITS.stackDescription} onChange={(e) => setDescription(e.target.value)} />
                  </FieldRowField>
                </FieldRow>
                <FieldRow>
                  <FieldRowField label={t.col.category} htmlFor="app-template-category">
                    <NativeSelect id="app-template-category" value={category} onChange={(e) => setCategory(e.target.value)}>
                      {appTemplateCategoryOptions(m, template.category).map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </NativeSelect>
                  </FieldRowField>
                </FieldRow>
              </>
            )}
            {slugEditable && (
              <FieldRow>
                <FieldRowField
                  label={t.detail.slug}
                  htmlFor="app-template-slug"
                  helpId="app-template-slug-hint"
                  errorId="app-template-slug-error"
                  help={t.detail.slugHint}
                  // The error takes the help's place: a pattern the slug breaks says the hint's own rule, a reserved one says it is taken.
                  error={slugInvalid ? (slugReserved ? <span role="alert">{t.reasons.slug_taken}</span> : t.detail.slugHint) : undefined}
                >
                  <Input
                    id="app-template-slug"
                    value={slug}
                    maxLength={48}
                    spellCheck={false}
                    aria-invalid={slugInvalid}
                    aria-describedby={slugInvalid ? "app-template-slug-error" : "app-template-slug-hint"}
                    onChange={(e) => setSlug(e.target.value)}
                  />
                </FieldRowField>
              </FieldRow>
            )}
          </div>
          {notice && !notice.ok && (
            <Alert variant="down" role="alert">
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy !== null} onClick={closeDetails}>{m.common.cancel}</Button>
            <Button type="button" disabled={busy !== null || (slugOnly ? !slugChanged : name.trim() === "") || slugInvalid} onClick={() => void saveDetails()}>{m.admin.templates.detail.save}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={archiving} onOpenChange={(open) => { if (!open && !busyRef.current) setArchiving(false); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.detail.archiveTitle}</DialogTitle>
            <DialogDescription>{t.detail.archiveBody}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setArchiving(false)}>{m.common.cancel}</Button>
            <Button type="button" variant="destructive" disabled={busy !== null} onClick={() => void archive()}>{t.detail.archiveConfirm}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
