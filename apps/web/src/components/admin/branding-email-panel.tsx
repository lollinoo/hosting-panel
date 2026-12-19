"use client";

import { useId, useMemo, useState } from "react";
import Link from "next/link";
import { RotateCcw, Send } from "lucide-react";
import {
  BRANDING_EMAIL_HEADER_STYLES,
  BRANDING_EMAIL_KINDS,
  BRANDING_EMAIL_CTA_MAX,
  BRANDING_EMAIL_FOOTER_TEXT_MAX,
  BRANDING_EMAIL_HEADER_SUBTITLE_MAX,
  BRANDING_EMAIL_HEADER_TITLE_MAX,
  BRANDING_EMAIL_INTRO_MAX,
  BRANDING_EMAIL_OUTRO_MAX,
  BRANDING_EMAIL_SUBJECT_MAX,
  BRANDING_FROM_NAME_MAX,
  BRANDING_NOTIFICATION_PLACEHOLDERS,
  BRANDING_PASSWORD_RESET_PLACEHOLDERS,
  BRANDING_SUBJECT_PREFIX_MAX,
  DEFAULT_BRANDING_EMAIL_CONFIG,
  DEFAULT_EMAIL_COPY,
  brandingAssetUrl,
  findBrandingPlaceholderIssues,
  renderBrandedEmail,
  resolveEmailLogoSlot,
  type BrandingAccent,
  type BrandingAssetsMap,
  type BrandingEmailConfig,
  type BrandingEmailHeaderStyle,
  type BrandingEmailKind,
  type BrandingLinks,
  type BrandingLocale,
  type LocalizedBrandingText,
  type MailTestResult,
  type NotificationEvent,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { ToggleSwitch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";

const SAMPLE_EVENTS: readonly NotificationEvent[] = [
  {
    id: "0123456789abcdef01234567",
    kind: "certificate_expiring",
    state: "opened",
    severity: "warning",
    site: "shop.example.test",
    host: "shop.example.test",
    name: null,
    component: null,
    disks: null,
    percent: null,
    date: "2026-12-31T00:00:00.000Z",
    operation: null,
  },
  {
    id: "fedcba9876543210fedcba98",
    kind: "site_container_down",
    state: "closed",
    severity: "critical",
    site: "blog.example.test",
    host: null,
    name: null,
    component: null,
    disks: null,
    percent: null,
    date: null,
    operation: null,
  },
];

type EditableTemplateKind = "password_reset" | "notification";

function isPlaceholderConfigured(placeholder: string, links: BrandingLinks): boolean {
  if (placeholder === "panel_name" || placeholder === "expiry_minutes") return true;
  if (placeholder === "support_email") return Boolean(links.supportEmail);
  if (placeholder === "support_url") return Boolean(links.supportUrl);
  if (placeholder === "website_url") return Boolean(links.websiteUrl);
  return false;
}

/**
 * Tab 3 of `/admin/branding`: email sender/header configuration, localized template copy overrides
 * with safe placeholder insertion, live 1:1 HTML/plain-text preview, and saved-config test delivery.
 */
export function BrandingEmailPanel({
  csrfToken,
  name,
  accent,
  assets,
  footerText,
  links,
  email,
  onEmailChange,
  hasUnsavedChanges,
  mailConfigured,
  adminEmail,
}: {
  csrfToken: string;
  name: string;
  accent: BrandingAccent;
  assets: BrandingAssetsMap;
  footerText: LocalizedBrandingText;
  links: BrandingLinks;
  email: BrandingEmailConfig;
  onEmailChange: (next: BrandingEmailConfig) => void;
  hasUnsavedChanges: boolean;
  mailConfigured: boolean;
  adminEmail: string;
}) {
  const m = useMessages();
  const t = m.admin.branding;
  const idBase = useId();

  const [editLocale, setEditLocale] = useState<BrandingLocale>("it");
  const [templateKind, setTemplateKind] = useState<EditableTemplateKind>("password_reset");
  const [activeField, setActiveField] = useState<"subject" | "intro" | "ctaLabel" | "outro">("intro");
  const [previewKind, setPreviewKind] = useState<BrandingEmailKind>("password_reset");
  const [previewLocale, setPreviewLocale] = useState<BrandingLocale>("it");
  const [previewFormat, setPreviewFormat] = useState<"html" | "text">("html");

  const [testTo, setTestTo] = useState(adminEmail);
  const [testBusy, setTestBusy] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const placeholderIssues = useMemo(() => findBrandingPlaceholderIssues({ links, email }), [links, email]);

  const previewLogoUrl = useMemo(() => {
    if (!email.showLogo) return null;
    const preferred = resolveEmailLogoSlot(email.headerStyle);
    const chosen =
      preferred === "logo_dark" ? (assets.logoDark ?? assets.logoLight) : assets.logoLight;
    return brandingAssetUrl(chosen);
  }, [assets.logoDark, assets.logoLight, email.headerStyle, email.showLogo]);

  const renderedPreview = useMemo(() => {
    const context = {
      name: name || "Hosting Panel",
      accent,
      footerText,
      links,
      email,
      logoSrc: previewLogoUrl,
    };
    if (previewKind === "password_reset") {
      return renderBrandedEmail(context, {
        kind: "password_reset",
        locale: previewLocale,
        link: "https://panel.example.test/reset-password#sample-token",
      });
    }
    if (previewKind === "notification") {
      return renderBrandedEmail(context, {
        kind: "notification",
        locale: previewLocale,
        audience: "customer",
        events: SAMPLE_EVENTS,
        omitted: 0,
        test: false,
        link: "https://panel.example.test/sites",
      });
    }
    return renderBrandedEmail(context, {
      kind: "test",
      locale: previewLocale,
      link: "https://panel.example.test",
    });
  }, [accent, email, footerText, links, name, previewKind, previewLocale, previewLogoUrl]);

  const updateEmail = (patch: Partial<BrandingEmailConfig>) => onEmailChange({ ...email, ...patch });

  const updateLocalized = (
    field: "headerTitle" | "headerSubtitle" | "footerText",
    value: string,
  ) => {
    updateEmail({
      [field]: { ...email[field], [editLocale]: value.trim() === "" ? null : value },
    });
  };

  const updatePasswordResetField = (field: "subject" | "intro" | "ctaLabel" | "outro", value: string) => {
    updateEmail({
      templates: {
        ...email.templates,
        passwordReset: {
          ...email.templates.passwordReset,
          [field]: { ...email.templates.passwordReset[field], [editLocale]: value.trim() === "" ? null : value },
        },
      },
    });
  };

  const updateNotificationField = (field: "intro" | "ctaLabel" | "outro", value: string) => {
    updateEmail({
      templates: {
        ...email.templates,
        notification: {
          ...email.templates.notification,
          [field]: { ...email.templates.notification[field], [editLocale]: value.trim() === "" ? null : value },
        },
      },
    });
  };

  function insertPlaceholder(token: string) {
    const snippet = `{{${token}}}`;
    if (templateKind === "password_reset") {
      const target = activeField;
      const current = email.templates.passwordReset[target][editLocale] ?? "";
      updatePasswordResetField(target, current ? `${current} ${snippet}` : snippet);
    } else {
      const target = activeField === "subject" ? "intro" : activeField;
      const current = email.templates.notification[target][editLocale] ?? "";
      updateNotificationField(target, current ? `${current} ${snippet}` : snippet);
    }
  }

  function resetCurrentTemplate() {
    if (templateKind === "password_reset") {
      updateEmail({
        templates: {
          ...email.templates,
          passwordReset: DEFAULT_BRANDING_EMAIL_CONFIG.templates.passwordReset,
        },
      });
    } else {
      updateEmail({
        templates: {
          ...email.templates,
          notification: DEFAULT_BRANDING_EMAIL_CONFIG.templates.notification,
        },
      });
    }
  }

  async function sendTestEmail() {
    if (testBusy) return;
    setTestNotice(null);
    setTestError(null);
    const recipient = testTo.trim();
    if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      setTestError(t.emailInvalidError);
      return;
    }
    setTestBusy(true);
    try {
      const res = await fetch("/api/admin/branding/test-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ to: recipient, kind: previewKind, locale: previewLocale }),
      });
      const json = (await res.json().catch(() => null)) as
        | { data?: MailTestResult; error?: { code?: string; details?: Array<{ reason?: string }> } }
        | null;
      if (res.ok && json?.data) {
        if (json.data.outcome === "sent") setTestNotice(t.testEmailSent);
        else if (json.data.outcome === "pending") setTestNotice(t.testEmailPending);
        else setTestError(format(t.testEmailProblem, { outcome: json.data.outcome }));
        return;
      }
      setTestError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
    } catch {
      setTestError(m.errors.generic);
    } finally {
      setTestBusy(false);
    }
  }

  const placeholders =
    templateKind === "password_reset" ? BRANDING_PASSWORD_RESET_PLACEHOLDERS : BRANDING_NOTIFICATION_PLACEHOLDERS;
  const defaultCopy = DEFAULT_EMAIL_COPY[editLocale];

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>{t.emailSenderTitle}</CardTitle>
          <CardDescription>{t.emailSenderHelp}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 md:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-fromName`}>{t.fromNameLabel}</Label>
              <Input
                id={`${idBase}-fromName`}
                value={email.fromName ?? ""}
                maxLength={BRANDING_FROM_NAME_MAX}
                placeholder={t.fromNamePlaceholder}
                onChange={(e) => updateEmail({ fromName: e.target.value.trim() === "" ? null : e.target.value })}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-replyTo`}>{t.replyToLabel}</Label>
              <Input
                id={`${idBase}-replyTo`}
                type="email"
                value={email.replyTo ?? ""}
                placeholder={t.replyToPlaceholder}
                onChange={(e) => updateEmail({ replyTo: e.target.value.trim() === "" ? null : e.target.value })}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-subjectPrefix`}>{t.subjectPrefixLabel}</Label>
              <Input
                id={`${idBase}-subjectPrefix`}
                value={email.subjectPrefix ?? ""}
                maxLength={BRANDING_SUBJECT_PREFIX_MAX}
                placeholder={t.subjectPrefixPlaceholder}
                onChange={(e) => updateEmail({ subjectPrefix: e.target.value.trim() === "" ? null : e.target.value })}
              />
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-headerStyle`}>{t.headerStyleLabel}</Label>
              <NativeSelect
                id={`${idBase}-headerStyle`}
                value={email.headerStyle}
                onChange={(e) => updateEmail({ headerStyle: e.target.value as BrandingEmailHeaderStyle })}
              >
                {BRANDING_EMAIL_HEADER_STYLES.map((style) => (
                  <option key={style} value={style}>
                    {t.headerStyles[style]}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="flex items-end">
              <div className="w-full">
                <ToggleSwitch
                  id={`${idBase}-showLogo`}
                  checked={email.showLogo}
                  onChange={(checked) => updateEmail({ showLogo: checked })}
                  label={t.showLogoInEmailLabel}
                  description={t.showLogoInEmailHelp}
                />
              </div>
            </div>
          </div>

          <div className="space-y-4 border-t border-border-soft pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-label font-medium text-text-2">{t.localeSelector}</p>
              <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5">
                {(["it", "en"] as const).map((loc) => (
                  <Button
                    key={loc}
                    type="button"
                    size="sm"
                    variant={editLocale === loc ? "default" : "ghost"}
                    onClick={() => setEditLocale(loc)}
                  >
                    {loc === "it" ? t.localeIt : t.localeEn}
                  </Button>
                ))}
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-headerTitle`}>{t.headerTitleLabel}</Label>
                <Input
                  id={`${idBase}-headerTitle`}
                  value={email.headerTitle[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_HEADER_TITLE_MAX}
                  placeholder={t.headerTitlePlaceholder}
                  onChange={(e) => updateLocalized("headerTitle", e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-headerSubtitle`}>{t.headerSubtitleLabel}</Label>
                <Input
                  id={`${idBase}-headerSubtitle`}
                  value={email.headerSubtitle[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_HEADER_SUBTITLE_MAX}
                  placeholder={t.headerSubtitlePlaceholder}
                  onChange={(e) => updateLocalized("headerSubtitle", e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-emailFooter`}>{t.emailFooterLabel}</Label>
              <Textarea
                id={`${idBase}-emailFooter`}
                rows={2}
                value={email.footerText[editLocale] ?? ""}
                maxLength={BRANDING_EMAIL_FOOTER_TEXT_MAX}
                placeholder={t.emailFooterPlaceholder}
                onChange={(e) => updateLocalized("footerText", e.target.value)}
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>{t.templatesTitle}</CardTitle>
              <CardDescription>{t.templatesHelp}</CardDescription>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={resetCurrentTemplate}>
              <RotateCcw aria-hidden className="size-3.5" />
              {t.resetTemplateDefaults}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-templateKind`}>{t.templateKindLabel}</Label>
              <NativeSelect
                id={`${idBase}-templateKind`}
                value={templateKind}
                onChange={(e) => {
                  const next = e.target.value as EditableTemplateKind;
                  setTemplateKind(next);
                  setPreviewKind(next);
                }}
              >
                <option value="password_reset">{t.templateKinds.password_reset}</option>
                <option value="notification">{t.templateKinds.notification}</option>
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-templateLocale`}>{t.localeSelector}</Label>
              <NativeSelect
                id={`${idBase}-templateLocale`}
                value={editLocale}
                onChange={(e) => {
                  const next = e.target.value as BrandingLocale;
                  setEditLocale(next);
                  setPreviewLocale(next);
                }}
              >
                <option value="it">{t.localeIt}</option>
                <option value="en">{t.localeEn}</option>
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="text-caption text-muted">{t.placeholdersLabel}</p>
            <div className="flex flex-wrap gap-1.5">
              {placeholders.map((ph) => {
                const configured = isPlaceholderConfigured(ph, links);
                return (
                  <Button
                    key={ph}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => insertPlaceholder(ph)}
                  >
                    <span className="font-mono">{`{{${ph}}}`}</span>
                    {!configured ? <span className="text-caption text-warn">({t.placeholderUnconfiguredHint})</span> : null}
                  </Button>
                );
              })}
            </div>
          </div>

          {templateKind === "password_reset" ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-pr-subject`}>{t.templateSubjectLabel}</Label>
                <Input
                  id={`${idBase}-pr-subject`}
                  value={email.templates.passwordReset.subject[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_SUBJECT_MAX}
                  placeholder={defaultCopy.passwordReset.subject}
                  onFocus={() => setActiveField("subject")}
                  onChange={(e) => updatePasswordResetField("subject", e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-pr-intro`}>{t.templateIntroLabel}</Label>
                <Textarea
                  id={`${idBase}-pr-intro`}
                  rows={3}
                  value={email.templates.passwordReset.intro[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_INTRO_MAX}
                  placeholder={defaultCopy.passwordReset.intro}
                  onFocus={() => setActiveField("intro")}
                  onChange={(e) => updatePasswordResetField("intro", e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-pr-cta`}>{t.templateCtaLabel}</Label>
                <Input
                  id={`${idBase}-pr-cta`}
                  value={email.templates.passwordReset.ctaLabel[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_CTA_MAX}
                  placeholder={defaultCopy.passwordReset.ctaLabel}
                  onFocus={() => setActiveField("ctaLabel")}
                  onChange={(e) => updatePasswordResetField("ctaLabel", e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-pr-outro`}>{t.templateOutroLabel}</Label>
                <Textarea
                  id={`${idBase}-pr-outro`}
                  rows={3}
                  value={email.templates.passwordReset.outro[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_OUTRO_MAX}
                  placeholder={defaultCopy.passwordReset.outro}
                  onFocus={() => setActiveField("outro")}
                  onChange={(e) => updatePasswordResetField("outro", e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-caption text-muted">
                {format(t.notificationAutoSubjectNote, { prefix: email.subjectPrefix ?? name })}
              </p>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-nf-intro`}>{t.templateIntroLabel}</Label>
                <Textarea
                  id={`${idBase}-nf-intro`}
                  rows={3}
                  value={email.templates.notification.intro[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_INTRO_MAX}
                  onFocus={() => setActiveField("intro")}
                  onChange={(e) => updateNotificationField("intro", e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-nf-cta`}>{t.templateCtaLabel}</Label>
                <Input
                  id={`${idBase}-nf-cta`}
                  value={email.templates.notification.ctaLabel[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_CTA_MAX}
                  placeholder={defaultCopy.notification.ctaLabel}
                  onFocus={() => setActiveField("ctaLabel")}
                  onChange={(e) => updateNotificationField("ctaLabel", e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-nf-outro`}>{t.templateOutroLabel}</Label>
                <Textarea
                  id={`${idBase}-nf-outro`}
                  rows={3}
                  value={email.templates.notification.outro[editLocale] ?? ""}
                  maxLength={BRANDING_EMAIL_OUTRO_MAX}
                  onFocus={() => setActiveField("outro")}
                  onChange={(e) => updateNotificationField("outro", e.target.value)}
                />
              </div>
            </div>
          )}

          {placeholderIssues.length > 0 ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>
                <ul className="list-disc space-y-1 pl-4">
                  {placeholderIssues.map((issue, idx) => (
                    <li key={`${issue.path.join(".")}-${idx}`}>
                      {format(t.placeholderErrors[issue.reason], { name: issue.placeholder })}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t.emailPreviewTitle}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor={`${idBase}-prev-kind`}>{t.templateKindLabel}</Label>
                <NativeSelect
                  id={`${idBase}-prev-kind`}
                  value={previewKind}
                  onChange={(e) => setPreviewKind(e.target.value as BrandingEmailKind)}
                >
                  {BRANDING_EMAIL_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {t.templateKinds[kind]}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${idBase}-prev-locale`}>{t.localeSelector}</Label>
                <NativeSelect
                  id={`${idBase}-prev-locale`}
                  value={previewLocale}
                  onChange={(e) => setPreviewLocale(e.target.value as BrandingLocale)}
                >
                  <option value="it">{t.localeIt}</option>
                  <option value="en">{t.localeEn}</option>
                </NativeSelect>
              </div>
            </div>

            <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5">
              <Button
                type="button"
                size="sm"
                variant={previewFormat === "html" ? "default" : "ghost"}
                onClick={() => setPreviewFormat("html")}
              >
                {t.emailPreviewFormatHtml}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={previewFormat === "text" ? "default" : "ghost"}
                onClick={() => setPreviewFormat("text")}
              >
                {t.emailPreviewFormatText}
              </Button>
            </div>
          </div>

          <div className="space-y-1 rounded-md border border-border bg-surface-2 p-3 text-caption">
            <div className="flex flex-wrap items-center gap-2">
              <Tag>{t.emailPreviewFrom}</Tag>
              <span className="font-medium text-foreground">{renderedPreview.fromName}</span>
              {renderedPreview.replyTo ? (
                <>
                  <Tag>{t.emailPreviewReplyTo}</Tag>
                  <span className="font-mono text-muted">{renderedPreview.replyTo}</span>
                </>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Tag>{t.emailPreviewSubject}</Tag>
              <span className="font-medium text-foreground">{renderedPreview.subject}</span>
            </div>
          </div>

          {previewFormat === "html" ? (
            <iframe
              sandbox=""
              title={t.emailPreviewIframeTitle}
              srcDoc={renderedPreview.html}
              className="h-120 w-full rounded-md border border-border bg-surface"
            />
          ) : (
            <pre className="max-h-120 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-2 p-4 font-mono text-caption text-foreground">
              {renderedPreview.text}
            </pre>
          )}

          <div className="space-y-3 border-t border-border-soft pt-4">
            <p className="text-body font-medium text-foreground">{t.testEmailTitle}</p>

            {!mailConfigured ? (
              <Alert variant="warn" role="status">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{t.testEmailRelayMissing}</span>
                  <Link href="/admin/mail" className="font-medium text-accent underline underline-offset-4">
                    {t.testEmailRelayLink}
                  </Link>
                </AlertDescription>
              </Alert>
            ) : null}

            {hasUnsavedChanges ? (
              <Alert variant="warn" role="status">
                <AlertDescription>{t.testEmailUnsavedWarning}</AlertDescription>
              </Alert>
            ) : null}

            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-64 flex-1 space-y-1.5">
                <Label htmlFor={`${idBase}-testTo`}>{t.testEmailRecipientLabel}</Label>
                <Input
                  id={`${idBase}-testTo`}
                  type="email"
                  value={testTo}
                  disabled={!mailConfigured || testBusy}
                  onChange={(e) => {
                    setTestTo(e.target.value);
                    setTestError(null);
                    setTestNotice(null);
                  }}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={!mailConfigured || testBusy}
                onClick={() => void sendTestEmail()}
              >
                <Send aria-hidden className="size-4" />
                {testBusy ? t.testEmailSending : t.testEmailSend}
              </Button>
            </div>

            {testError ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{testError}</AlertDescription>
              </Alert>
            ) : null}
            {testNotice ? (
              <Alert variant="ok" role="status">
                <AlertDescription>{testNotice}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
