"use client";

import { useState } from "react";
import { Mail, MessageCircle, Send, Settings2, Trash2, Webhook } from "lucide-react";
import { NOTIFICATION_CHANNEL_KINDS, NOTIFICATION_MAX_RECIPIENTS } from "@hosting-panel/contracts";
import type {
  NotificationChannelKind,
  NotificationDeliveryDto,
  NotificationGroup,
  NotificationSettingsDto,
  NotificationTestResultDto,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection } from "@/components/ui/catalog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Drawer } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/ui/states";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { ChipToggle, ToggleSwitch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { notificationChannelInput, notificationInputErrors } from "@/lib/notification-form";
import type { NotificationField as Field, NotificationFieldErrors as FieldErrors } from "@/lib/notification-form";

/** The tone of a message's outcome: delivered, not delivered, and still on its way. */
const DELIVERY_TONE: Record<NotificationDeliveryDto["status"], Tone> = { sent: "ok", failed: "down", pending: "busy" };

const CHANNEL_ICON: Record<NotificationChannelKind, typeof Mail> = {
  email: Mail,
  webhook: Webhook,
  telegram: MessageCircle,
};

const EXAMPLE_ADDRESS = "https://hooks.example.com/alerts"; // examples, not copy
const EXAMPLE_CHAT = "-1001234567890";

interface ChannelDraft {
  enabled: boolean;
  groups: readonly NotificationGroup[];
  recipients: string;
  url: string;
  signingKey: string;
  dropKey: boolean;
  botToken: string;
  chat: string;
}

function draftsFrom(data: NotificationSettingsDto): Record<NotificationChannelKind, ChannelDraft> {
  return {
    email: {
      enabled: data.channels.email?.enabled ?? true,
      groups: data.channels.email?.groups ?? data.groups,
      recipients: (data.channels.email?.recipients ?? []).join("\n"),
      url: "", // write-only: never filled from the server
      signingKey: "",
      dropKey: false,
      botToken: "",
      chat: "",
    },
    webhook: {
      enabled: data.channels.webhook?.enabled ?? true,
      groups: data.channels.webhook?.groups ?? data.groups,
      recipients: "",
      url: "",
      signingKey: "",
      dropKey: false,
      botToken: "",
      chat: "",
    },
    telegram: {
      enabled: data.channels.telegram?.enabled ?? true,
      groups: data.channels.telegram?.groups ?? data.groups,
      recipients: "",
      url: "",
      signingKey: "",
      dropKey: false,
      botToken: "",
      chat: data.channels.telegram?.chat ?? "",
    },
  };
}

/**
 * Notification settings of one scope (server or customer, ADR-0040 N11) in Catalog + Drawer layout:
 * three compact delivery-channel rows with quick toggle & test actions, a shared right Drawer for
 * detailed channel configuration, and the latest deliveries table. Stored secrets never come back
 * from the API.
 */
export function NotificationSettings({
  csrfToken,
  initial,
  base,
  initialDrawer = null,
}: {
  csrfToken: string;
  initial: NotificationSettingsDto;
  base: string;
  initialDrawer?: NotificationChannelKind | null;
}) {
  const m = useMessages();
  const t = m.notifications;
  const c = m.notifications.catalog;
  const locale = useLocale();

  const [data, setData] = useState(initial);
  const [drafts, setDrafts] = useState<Record<NotificationChannelKind, ChannelDraft>>(() => draftsFrom(initial));
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<NotificationChannelKind, FieldErrors>>>({});
  const [drawerKind, setDrawerKind] = useState<NotificationChannelKind | null>(initialDrawer);
  const [removingKind, setRemovingKind] = useState<NotificationChannelKind | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState<{ kind: NotificationChannelKind; result: NotificationTestResultDto } | null>(null);

  const forServer = data.audience === "server";
  const groupText = t.group[data.audience] as Record<string, string>;
  const hintClass = "text-caption text-muted";

  const when = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  // Only a mail keeps where it went; a webhook or a chat message does not, and its channel may point elsewhere now.
  const to = (d: NotificationDeliveryDto): string => d.recipient ?? t[d.channel].title;

  const fieldText = (key: string): string | null => {
    const f = t.field as Record<string, string>;
    return Object.hasOwn(f, key) ? format(f[key]!, { max: NOTIFICATION_MAX_RECIPIENTS }) : null;
  };

  function updateDraft(kind: NotificationChannelKind, patch: Partial<ChannelDraft>) {
    setDrafts((prev) => ({ ...prev, [kind]: { ...prev[kind], ...patch } }));
  }

  function toggleGroup(kind: NotificationChannelKind, g: NotificationGroup) {
    const cur = drafts[kind].groups;
    const next = cur.includes(g) ? cur.filter((x) => x !== g) : [...cur, g];
    updateDraft(kind, { groups: next });
  }

  async function call(method: string, target: string, body?: unknown) {
    const res = await fetch(target, {
      method,
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { res, json: await res.json().catch(() => null) };
  }

  function clearFeedback() {
    setError(null);
    setNotice(null);
    setTested(null);
  }

  async function saveChannel(kind: NotificationChannelKind, overrideDraft?: ChannelDraft): Promise<boolean> {
    clearFeedback();
    const saved = data.channels[kind];
    const values = overrideDraft ?? drafts[kind];
    const input = notificationChannelInput(kind, data.audience, data.groups, values);
    const errs = notificationInputErrors(kind, data.audience, saved === null, input);
    setFieldErrors((prev) => ({ ...prev, [kind]: errs.fields }));
    if (errs.other) setError(m.errors.VALIDATION_ERROR);
    if (errs.other || Object.keys(errs.fields).length) return false;

    setBusy(`save:${kind}`);
    try {
      const { res, json } = await call("PUT", `${base}/channels/${kind}`, input);
      if (res.ok && json?.data) {
        const nextData = json.data as NotificationSettingsDto;
        setData(nextData);
        updateDraft(kind, {
          enabled: nextData.channels[kind]?.enabled ?? values.enabled,
          groups: nextData.channels[kind]?.groups ?? values.groups,
          recipients: (nextData.channels.email?.recipients ?? []).join("\n"),
          url: "",
          signingKey: "",
          dropKey: false,
          botToken: "",
          chat: nextData.channels.telegram?.chat ?? values.chat,
        });
        setNotice(`${t[kind].title}: ${t.saved}`);
        return true;
      }
      const code: string = refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason);
      const details: { field?: string; message?: string }[] = json?.error?.details ?? [];
      const known = code === "VALIDATION_ERROR" ? details.filter((d) => d.message && fieldText(d.message)) : [];
      if (known.length) {
        setFieldErrors((prev) => ({
          ...prev,
          [kind]: Object.fromEntries(known.map((d) => [d.field ?? "groups", d.message!])),
        }));
      } else {
        setError(errorMessage(m, code));
      }
      return false;
    } catch {
      setError(m.errors.generic);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function quickToggleEnabled(kind: NotificationChannelKind, nextEnabled: boolean) {
    const nextDraft = { ...drafts[kind], enabled: nextEnabled };
    updateDraft(kind, { enabled: nextEnabled });
    if (data.channels[kind]) {
      await saveChannel(kind, nextDraft);
    }
  }

  async function removeChannel(kind: NotificationChannelKind) {
    clearFeedback();
    setBusy(`remove:${kind}`);
    try {
      const { res, json } = await call("DELETE", `${base}/channels/${kind}`);
      if (res.ok && json?.data) {
        const nextData = json.data as NotificationSettingsDto;
        setData(nextData);
        updateDraft(kind, {
          enabled: true,
          groups: nextData.groups,
          recipients: "",
          url: "",
          signingKey: "",
          dropKey: false,
          botToken: "",
          chat: "",
        });
        setFieldErrors((prev) => ({ ...prev, [kind]: {} }));
        setNotice(`${t[kind].title}: ${t.removed}`);
        setDrawerKind(null);
      } else {
        setError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
      setRemovingKind(null);
    }
  }

  async function sendTest(kind: NotificationChannelKind) {
    clearFeedback();
    setBusy(`test:${kind}`);
    try {
      const { res, json } = await call("POST", `${base}/channels/${kind}/test`);
      if (res.ok && json?.data) {
        setTested({ kind, result: json.data as NotificationTestResultDto });
        const fresh = await fetch(base, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (fresh?.data) setData(fresh.data as NotificationSettingsDto);
      } else {
        const code: string = refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason);
        setError(code === "RATE_LIMITED" ? t.testTooSoon : code === "NOT_SUPPORTED" ? t.testNoRecipient : errorMessage(m, code));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  const activeCount = NOTIFICATION_CHANNEL_KINDS.filter((k) => Boolean(data.channels[k]?.enabled)).length;
  const activeKind = drawerKind;
  const activeSaved = activeKind ? data.channels[activeKind] : null;
  const activeDraft = activeKind ? drafts[activeKind] : null;
  const activeErrors = activeKind ? (fieldErrors[activeKind] ?? {}) : {};
  const id = (kind: NotificationChannelKind, name: string) => `notify-${kind}-${name}`;
  const described = (kind: NotificationChannelKind, k: Field, hint?: string) =>
    [hint, fieldErrors[kind]?.[k] ? id(kind, `${k}-err`) : null].filter(Boolean).join(" ") || undefined;

  return (
    <div className="space-y-6">
      {!data.mailReady && (
        <Alert role="status">
          <AlertDescription>{t.mailNotReady[data.audience]}</AlertDescription>
        </Alert>
      )}

      <div role="status" className="space-y-2 text-body empty:sr-only">
        {notice && (
          <Alert>
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        {tested && (
          <Alert variant={tested.result.outcome === "sent" ? "default" : "destructive"}>
            <AlertDescription>
              <span className="font-medium">{t[tested.kind].title}: </span>
              <span>{tested.result.outcome === "sent" ? t.testSent : t.testFailed}</span>
              {tested.result.problem ? ` ${t.problem[tested.result.problem]}` : ""}
              {tested.result.problem && tested.result.httpStatus !== null
                ? ` (${format(t.httpStatus, { status: tested.result.httpStatus })})`
                : ""}
            </AlertDescription>
          </Alert>
        )}
      </div>

      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <CatalogSection
        title={c.channelsTitle}
        description={c.channelsDesc}
        badge={<Tag>{format(c.activeCount, { active: activeCount, total: NOTIFICATION_CHANNEL_KINDS.length })}</Tag>}
      >
        <CatalogList>
          {NOTIFICATION_CHANNEL_KINDS.map((kind) => {
            const Icon = CHANNEL_ICON[kind];
            const saved = data.channels[kind];
            const state = saved === null ? t.state.none : saved.enabled ? t.state.on : t.state.off;
            const intro = kind === "email" ? t.email.intro[data.audience] : t[kind].intro;
            const emailSaved = kind === "email" ? data.channels.email : null;
            const webhookSaved = kind === "webhook" ? data.channels.webhook : null;
            const telegramSaved = kind === "telegram" ? data.channels.telegram : null;

            return (
              <CatalogRow
                key={kind}
                icon={<Icon className="size-5" aria-hidden />}
                highlighted={Boolean(saved?.enabled)}
                title={t[kind].title}
                meta={
                  <>
                    <StatusPill tone={saved?.enabled ? "ok" : "idle"}>{state}</StatusPill>
                    {emailSaved?.recipients && emailSaved.recipients.length > 0 ? (
                      <Tag>{format(c.recipientsCount, { count: emailSaved.recipients.length })}</Tag>
                    ) : null}
                    {webhookSaved ? <Tag>{webhookSaved.host}</Tag> : null}
                    {webhookSaved?.signed ? <Tag>{c.signedTag}</Tag> : null}
                    {telegramSaved ? <Tag>{telegramSaved.chat}</Tag> : null}
                    {saved ? <Tag>{format(c.groupsCount, { count: saved.groups.length })}</Tag> : null}
                  </>
                }
                summary={
                  saved
                    ? saved.groups.map((g) => groupText[g]).join(" · ")
                    : intro
                }
                actions={
                  <>
                    {saved ? (
                      <ToggleSwitch
                        checked={saved.enabled}
                        disabled={busy !== null}
                        ariaLabel={format(c.toggleChannel, { channel: t[kind].title })}
                        onChange={(next) => void quickToggleEnabled(kind, next)}
                      />
                    ) : null}
                    {saved ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() => sendTest(kind)}
                      >
                        <Send className="size-3.5" aria-hidden />
                        {busy === `test:${kind}` ? t.testing : t.test}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant={saved ? "outline" : "default"}
                      disabled={busy !== null}
                      onClick={() => setDrawerKind(kind)}
                    >
                      <Settings2 className="size-3.5" aria-hidden />
                      {saved ? c.edit : c.configure}
                    </Button>
                  </>
                }
              />
            );
          })}
        </CatalogList>
      </CatalogSection>

      <CatalogSection title={t.deliveries.title} description={t.deliveries.hint} badge={<Tag>{data.deliveries.length}</Tag>}>
        {data.deliveries.length === 0 ? (
          <div className="p-5">
            <EmptyState title={t.deliveries.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="hidden sm:table-cell">{t.deliveries.colWhen}</TableHead>
                <TableHead>{t.deliveries.colChannel}</TableHead>
                <TableHead className="hidden md:table-cell">{t.deliveries.colWhat}</TableHead>
                <TableHead className="hidden sm:table-cell">{t.deliveries.colTo}</TableHead>
                <TableHead>{t.deliveries.colOutcome}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.deliveries.map((d) => (
                <TableRow key={d.id} className="align-top">
                  <TableCell className="hidden sm:table-cell whitespace-nowrap">{when(d.createdAt)}</TableCell>
                  <TableCell>
                    {t[d.channel].title}
                    {/* The time stays with the channel where the column of its own is hidden. */}
                    <span className="block text-caption text-muted sm:hidden">{when(d.createdAt)}</span>
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    {d.test ? t.deliveries.test : format(t.deliveries.events, { opened: d.opened, closed: d.closed })}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell break-all">{to(d)}</TableCell>
                  <TableCell>
                    <StatusPill tone={DELIVERY_TONE[d.status]}>{t.deliveries.status[d.status]}</StatusPill>
                    {d.problem && <p className="mt-1 text-caption text-muted">{t.problem[d.problem]}</p>}
                    {d.problem && d.httpStatus !== null && (
                      <p className="text-caption text-muted">{format(t.httpStatus, { status: d.httpStatus })}</p>
                    )}
                    {d.status === "pending" && d.attempts !== 0 && (
                      <p className="text-caption text-muted">{format(t.deliveries.attempts, { count: d.attempts })}</p>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CatalogSection>

      <Drawer
        open={activeKind !== null}
        onOpenChange={(open) => {
          if (!open) setDrawerKind(null);
        }}
        title={activeKind ? t[activeKind].title : ""}
        description={activeKind ? (activeKind === "email" ? t.email.intro[data.audience] : t[activeKind].intro) : undefined}
      >
        {activeKind && activeDraft ? (
          <form
            className="space-y-5"
            noValidate
            onSubmit={async (e) => {
              e.preventDefault();
              const ok = await saveChannel(activeKind);
              if (ok) setDrawerKind(null);
            }}
          >
            <ToggleSwitch
              id={id(activeKind, "enabled")}
              checked={activeDraft.enabled}
              onChange={(enabled) => updateDraft(activeKind, { enabled })}
              label={t.enabled}
            />

            {activeKind === "email" && !data.mailReady && (
              <Alert role="status">
                <AlertDescription>{t.mailNotReady[data.audience]}</AlertDescription>
              </Alert>
            )}

            {activeKind === "email" && forServer && (
              <div className="space-y-1.5">
                <Label htmlFor={id("email", "recipients")}>{t.email.recipients}</Label>
                <Textarea
                  id={id("email", "recipients")}
                  rows={3}
                  value={activeDraft.recipients}
                  onChange={(e) => updateDraft("email", { recipients: e.target.value })}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={!!activeErrors.recipients}
                  aria-describedby={described("email", "recipients", id("email", "recipients-hint"))}
                />
                <p id={id("email", "recipients-hint")} className={hintClass}>
                  {format(t.email.recipientsHint, { max: NOTIFICATION_MAX_RECIPIENTS })}
                </p>
                {activeErrors.recipients ? (
                  <p id={id("email", "recipients-err")} className="text-caption text-down">
                    {fieldText(activeErrors.recipients)}
                  </p>
                ) : null}
              </div>
            )}

            {activeKind === "webhook" && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={id("webhook", "url")}>{t.webhook.url}</Label>
                  <Input
                    id={id("webhook", "url")}
                    type="url"
                    value={activeDraft.url}
                    onChange={(e) => updateDraft("webhook", { url: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={EXAMPLE_ADDRESS}
                    aria-invalid={!!activeErrors.url}
                    aria-describedby={described("webhook", "url", id("webhook", "url-hint"))}
                  />
                  <p id={id("webhook", "url-hint")} className={hintClass}>
                    {data.channels.webhook
                      ? format(t.webhook.urlStored, { host: data.channels.webhook.host })
                      : t.webhook.urlHint}
                  </p>
                  {activeErrors.url ? (
                    <p id={id("webhook", "url-err")} className="text-caption text-down">
                      {fieldText(activeErrors.url)}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={id("webhook", "signingKey")}>{t.webhook.signingKey}</Label>
                  <Input
                    id={id("webhook", "signingKey")}
                    type="password"
                    value={activeDraft.signingKey}
                    onChange={(e) => updateDraft("webhook", { signingKey: e.target.value })}
                    autoComplete="new-password"
                    disabled={activeDraft.dropKey}
                    placeholder={data.channels.webhook?.signed ? t.webhook.keyKeep : undefined}
                    aria-invalid={!!activeErrors.signingKey}
                    aria-describedby={described("webhook", "signingKey", id("webhook", "signingKey-hint"))}
                  />
                  <div id={id("webhook", "signingKey-hint")} className={hintClass}>
                    <p>
                      {format(t.webhook.keyIs, {
                        state: data.channels.webhook?.signed ? t.webhook.keySet : t.webhook.keyNotSet,
                      })}
                    </p>
                    <p>{t.webhook.signingKeyHint}</p>
                  </div>
                  {data.channels.webhook?.signed && (
                    <ToggleSwitch
                      id={id("webhook", "dropKey")}
                      checked={activeDraft.dropKey}
                      onChange={(dropKey) => updateDraft("webhook", { dropKey })}
                      label={t.webhook.dropKey}
                    />
                  )}
                  {activeErrors.signingKey ? (
                    <p id={id("webhook", "signingKey-err")} className="text-caption text-down">
                      {fieldText(activeErrors.signingKey)}
                    </p>
                  ) : null}
                </div>
              </>
            )}

            {activeKind === "telegram" && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={id("telegram", "botToken")}>{t.telegram.botToken}</Label>
                  <Input
                    id={id("telegram", "botToken")}
                    type="password"
                    value={activeDraft.botToken}
                    onChange={(e) => updateDraft("telegram", { botToken: e.target.value })}
                    autoComplete="new-password"
                    placeholder={data.channels.telegram ? t.telegram.tokenKeep : undefined}
                    aria-invalid={!!activeErrors.botToken}
                    aria-describedby={described("telegram", "botToken", id("telegram", "botToken-hint"))}
                  />
                  <p id={id("telegram", "botToken-hint")} className={hintClass}>
                    {format(t.telegram.tokenIs, {
                      state: data.channels.telegram ? t.telegram.tokenSet : t.telegram.tokenNotSet,
                    })}
                  </p>
                  {activeErrors.botToken ? (
                    <p id={id("telegram", "botToken-err")} className="text-caption text-down">
                      {fieldText(activeErrors.botToken)}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={id("telegram", "chat")}>{t.telegram.chat}</Label>
                  <Input
                    id={id("telegram", "chat")}
                    value={activeDraft.chat}
                    onChange={(e) => updateDraft("telegram", { chat: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={EXAMPLE_CHAT}
                    aria-invalid={!!activeErrors.chat}
                    aria-describedby={described("telegram", "chat", id("telegram", "chat-hint"))}
                  />
                  <p id={id("telegram", "chat-hint")} className={hintClass}>
                    {t.telegram.chatHint}
                  </p>
                  {activeErrors.chat ? (
                    <p id={id("telegram", "chat-err")} className="text-caption text-down">
                      {fieldText(activeErrors.chat)}
                    </p>
                  ) : null}
                </div>
              </>
            )}

            <fieldset className="space-y-2.5" aria-describedby={described(activeKind, "groups")}>
              <legend className="text-label font-medium text-text-2">{t.groupsLegend}</legend>
              <div className="flex flex-wrap gap-2">
                {data.groups.map((g) => (
                  <ChipToggle
                    key={g}
                    selected={activeDraft.groups.includes(g)}
                    onToggle={() => toggleGroup(activeKind, g)}
                  >
                    {groupText[g]}
                  </ChipToggle>
                ))}
              </div>
              {activeErrors.groups ? (
                <p id={id(activeKind, "groups-err")} className="text-caption text-down">
                  {fieldText(activeErrors.groups)}
                </p>
              ) : null}
            </fieldset>

            {activeSaved && <p className={hintClass}>{t.testHint}</p>}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
              {activeSaved ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => setRemovingKind(activeKind)}
                >
                  <Trash2 className="size-3.5" aria-hidden />
                  {t.remove}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex flex-wrap items-center gap-2">
                {activeSaved ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => sendTest(activeKind)}
                  >
                    {busy === `test:${activeKind}` ? t.testing : t.test}
                  </Button>
                ) : null}
                <Button type="submit" disabled={busy !== null}>
                  {busy === `save:${activeKind}` ? t.saving : t.save}
                </Button>
              </div>
            </div>
          </form>
        ) : null}
      </Drawer>

      <Dialog open={removingKind !== null} onOpenChange={(o) => !o && setRemovingKind(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.removeTitle}</DialogTitle>
            <DialogDescription>{t.removeConfirm}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRemovingKind(null)}>
              {t.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy !== null}
              onClick={() => (removingKind ? removeChannel(removingKind) : undefined)}
            >
              {busy?.startsWith("remove:") ? t.removing : t.remove}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
