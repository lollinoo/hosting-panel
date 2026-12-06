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
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { APP_STACK_STATUS_TONE } from "@/components/app-stacks/app-stack-view";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appTemplateRefusalText, isStoredVersionRefusal } from "@/components/admin/app-template-text";

const SELECT_CLASS = "flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm";

/** A built-in template is part of the product and an archived one is already gone from the catalog. */
export function canArchiveAppTemplate(t: Pick<AdminAppTemplateDetailDto, "archivedAt" | "builtIn">): boolean {
  return t.archivedAt === null && !t.builtIn;
}

/** The known categories in catalog order; a stored unknown one comes first, shown raw, so saving keeps it. */
export function appTemplateCategoryOptions(m: Messages, current: string): { value: string; label: string }[] {
  const known = Object.entries(m.admin.appTemplates.category).map(([value, label]) => ({ value, label }));
  return known.some((o) => o.value === current) ? known : [{ value: current, label: current }, ...known];
}

/** One application template: whether customers are offered it, its name, description and category, its content, its versions (make default, new from), its installations and archiving. */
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

  return (
    <div className="space-y-6">
      {busy !== null ? (
        <p role="status" className="text-sm text-muted-foreground">{t.detail.working}</p>
      ) : (
        shown && (
          <Alert variant={shown.ok ? "default" : "destructive"} role={shown.ok ? "status" : "alert"}>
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

      <Card>
        <CardContent className="space-y-4 pt-6">
          {archived && (
            <Alert role="note">
              <AlertDescription>{m.admin.templates.detail.archivedNotice}</AlertDescription>
            </Alert>
          )}
          {template.builtIn && !archived && <p className="text-sm text-muted-foreground">{m.admin.templates.detail.builtInNotice}</p>}
          <div className="flex items-start gap-2 text-sm">
            <input
              id="app-template-enabled"
              type="checkbox"
              role="switch"
              className="mt-1"
              aria-describedby="app-template-enabled-hint"
              checked={template.enabled}
              disabled={archived || template.defaultVersionId === null || busy !== null}
              // Only offering checks the default version again; taking the offer back checks nothing.
              onChange={(e) =>
                void run(`enabled:${e.target.checked}`, "PATCH", url, { enabled: e.target.checked }, t.detail.saved, e.target.checked ? null : undefined)
              }
            />
            <div>
              <Label htmlFor="app-template-enabled">{t.detail.enabled}</Label>
              <p id="app-template-enabled-hint" className="text-muted-foreground">{t.detail.enabledHint}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {!archived && (
              <>
                <Button type="button" variant="outline" disabled={busy !== null} onClick={openDetails}>
                  {t.detail.editDetails}
                </Button>
                <Button asChild variant="outline">
                  <Link href={`/admin/templates/apps/${encodeURIComponent(template.id)}/edit`}>{t.detail.editContent}</Link>
                </Button>
              </>
            )}
            {slugOnly && (
              <Button type="button" variant="outline" disabled={busy !== null} onClick={openDetails}>
                {t.detail.editSlug}
              </Button>
            )}
            {canArchiveAppTemplate(template) && (
              <Button type="button" variant="destructive" disabled={busy !== null} onClick={() => setArchiving(true)}>
                {t.detail.archive}
              </Button>
            )}
          </div>
          {!archived && <p className="text-sm text-muted-foreground">{t.detail.editContentHint}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t.detail.versions}</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{m.admin.templates.col.version}</TableHead>
                <TableHead>{t.detail.createdAt}</TableHead>
                <TableHead>{t.col.installations}</TableHead>
                <TableHead>{m.admin.templates.col.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {template.versions.map((v) => {
                const isDefault = v.id === template.defaultVersionId;
                return (
                  <TableRow key={v.id}>
                    <TableCell className="font-medium">
                      {format(t.versionLabel, { n: v.versionNumber })}
                      {isDefault && <Badge variant="success" className="ml-2">{t.detail.isDefault}</Badge>}
                    </TableCell>
                    <TableCell><time dateTime={v.createdAt}>{date.format(new Date(v.createdAt))}</time></TableCell>
                    <TableCell>{v.installations}</TableCell>
                    <TableCell className="space-x-2">
                      <Button asChild size="sm" variant="outline">
                        <Link href={`/admin/templates/apps/${encodeURIComponent(template.id)}/edit?version=${encodeURIComponent(v.id)}`}>
                          {t.detail.newFrom}
                        </Link>
                      </Button>
                      {!isDefault && !archived && (
                        <Button type="button" size="sm" variant="outline" disabled={busy !== null}
                          onClick={() => void run(`default:${v.id}`, "PATCH", url, { defaultVersionId: v.id }, t.detail.saved, v.id)}>
                          {t.detail.makeDefault}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t.detail.usage}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {usage === null ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{t.detail.usageError}</AlertDescription>
            </Alert>
          ) : usage.stacks.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t.detail.usageEmpty}</p>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.col.name}</TableHead>
                    <TableHead>{t.detail.usageCustomer}</TableHead>
                    <TableHead>{t.col.version}</TableHead>
                    <TableHead>{t.col.state}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {usage.stacks.map((s) => (
                    <TableRow key={s.id}>
                      <TableCell className="font-medium">{s.name}</TableCell>
                      <TableCell>{s.organizationName}</TableCell>
                      <TableCell>{format(t.versionLabel, { n: s.versionNumber })}</TableCell>
                      <TableCell><Badge variant={APP_STACK_STATUS_TONE[s.status]}>{t.stackStatus[s.status]}</Badge></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {usage.truncated && <p className="text-sm text-muted-foreground">{t.detail.usageTruncated}</p>}
            </>
          )}
        </CardContent>
      </Card>

      <Dialog open={editing} onOpenChange={(open) => { if (!open) closeDetails(); }}>
        <DialogContent aria-describedby="app-template-details-hint">
          <DialogHeader>
            <DialogTitle>{slugOnly ? t.detail.editSlug : t.detail.editDetails}</DialogTitle>
            <p id="app-template-details-hint" className="text-sm text-muted-foreground">{slugOnly ? t.detail.slugOnlyHint : t.detail.detailsHint}</p>
          </DialogHeader>
          <div className="space-y-4">
            {!slugOnly && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="app-template-name">{t.col.name}</Label>
                  <Input id="app-template-name" value={name} maxLength={APP_TEMPLATE_LIMITS.stackName} onChange={(e) => setName(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="app-template-description">{m.admin.templates.detail.description}</Label>
                  <Textarea id="app-template-description" rows={3} value={description} maxLength={APP_TEMPLATE_LIMITS.stackDescription} onChange={(e) => setDescription(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="app-template-category">{t.col.category}</Label>
                  <select id="app-template-category" value={category} className={SELECT_CLASS} onChange={(e) => setCategory(e.target.value)}>
                    {appTemplateCategoryOptions(m, template.category).map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </div>
              </>
            )}
            {slugEditable && (
              <div className="space-y-1.5">
                <Label htmlFor="app-template-slug">{t.detail.slug}</Label>
                <Input
                  id="app-template-slug"
                  value={slug}
                  maxLength={48}
                  spellCheck={false}
                  aria-invalid={slugInvalid}
                  aria-describedby={slugReserved ? "app-template-slug-hint app-template-slug-error" : "app-template-slug-hint"}
                  onChange={(e) => setSlug(e.target.value)}
                />
                <p id="app-template-slug-hint" className={slugInvalid && !slugReserved ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                  {t.detail.slugHint}
                </p>
                {slugReserved && (
                  <p id="app-template-slug-error" role="alert" className="text-sm text-destructive">{t.reasons.slug_taken}</p>
                )}
              </div>
            )}
          </div>
          {notice && !notice.ok && (
            <Alert variant="destructive" role="alert">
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
