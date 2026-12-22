"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import {
  BRANDING_ACCENT_KEYS,
  BRANDING_FOOTER_TEXT_MAX,
  BRANDING_META_DESCRIPTION_MAX,
  BRANDING_NAME_MAX,
  BRANDING_TAGLINE_MAX,
  BRANDING_URL_MAX,
  BrandingEmailAddressSchema,
  BrandingHttpsUrlSchema,
  BrandingInputSchema,
  BrandingNameSchema,
  cloneDefaultAdminBranding,
  findBrandingPlaceholderIssues,
  mergeBrandingInput,
  CustomerBrandingEditorDtoSchema,
  CustomerBrandingPatchSchema,
  OwnerBrandingEditorDtoSchema,
  type AdminBrandingDto,
  type BrandingAssetsMap,
  type BrandingDomainDto,
  type BrandingInput,
  type BrandingLinks,
  type BrandingLocale,
} from "@hosting-panel/contracts";
import { BrandingAssetsPanel } from "@/components/admin/branding-assets-panel";
import { BrandingDomainPanel } from "@/components/admin/branding-domain-panel";
import { APPROVE, INHERIT, brandingDraft, emailEdits, fieldAt, type Edit, type Edits, type Editor } from "@/components/admin/branding-draft";
import { BrandingEmailPanel } from "@/components/admin/branding-email-panel";
import { BrandingLoginPreview } from "@/components/admin/branding-login-preview";
import { BrandingPreview } from "@/components/admin/branding-preview";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FOCUS_RING } from "@/components/ui/focus";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleSwitch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { cn } from "@/lib/utils";

const ENDPOINT = "/api/admin/branding";

type InitialBranding = Omit<BrandingInput, "assets"> & { readonly assets?: BrandingAssetsMap };

export type NameProblem = "required" | "tooLong" | "notShown";

/** What is wrong with a typed name, by the API's own rules (the contracts' schema), or null when it is fine. */
export function nameProblem(name: string): NameProblem | null {
  const parsed = BrandingNameSchema.safeParse(name);
  if (parsed.success) return null;
  const codes = new Set(parsed.error.issues.map((i) => i.code));
  return codes.has("too_small") ? "required" : codes.has("too_big") ? "tooLong" : "notShown";
}

/**
 * The index of the swatch a key leads to, or null for a key that moves nothing, so it keeps its own job (Tab leaves the
 * group). The arrows wrap round, and Home and End go to the ends, as a radio group does.
 */
export function accentIndexAfterKey(key: string, index: number, count: number): number | null {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

function hydrateInitial({ assets, ...raw }: InitialBranding): AdminBrandingDto {
  const base = cloneDefaultAdminBranding();
  return mergeBrandingInput({ ...base, assets: assets ?? base.assets }, raw);
}

export function BrandingForm({
  csrfToken,
  initial,
  editor: initialEditor,
  orgId,
  customerName,
  domain,
  openDomain,
  mailConfigured = false,
  adminEmail = "",
}: {
  csrfToken: string;
  initial: InitialBranding;
  editor?: Editor;
  orgId?: string;
  customerName?: string;
  domain?: BrandingDomainDto | null;
  openDomain?: boolean;
  mailConfigured?: boolean;
  adminEmail?: string;
}) {
  const m = useMessages();
  const t = m.admin.branding;
  const router = useRouter();
  const nameId = useId();
  const helpId = useId();
  const errorId = useId();
  const accentLabelId = useId();
  const idBase = useId();
  const swatches = useRef<(HTMLButtonElement | null)[]>([]);
  const nameInput = useRef<HTMLInputElement>(null);

  const [saved, setSaved] = useState(() => hydrateInitial(initial));
  const [editor, setEditor] = useState(initialEditor);
  const admin = !editor || "approved" in editor;
  const identity = admin || editor?.delegation.identity;
  const access = admin || editor?.delegation.access;
  const endpoint = !editor ? ENDPOINT : admin
    ? `${ENDPOINT}/customers/${encodeURIComponent(orgId!)}`
    : `/api/bff/orgs/${encodeURIComponent(orgId!)}/branding/editor`;
  const [tab, setTab] = useState(openDomain && editor && admin ? "domain" : identity ? "identity" : "login");
  const [loginLocale, setLoginLocale] = useState<BrandingLocale>("it");
  const [edits, setEdits] = useState<Edits>({});
  const [delegation, setDelegation] = useState<Editor["delegation"]>();
  const [reading, setReading] = useState(false);
  const [currentDomain, setCurrentDomain] = useState(domain);
  const permissions = delegation ?? editor?.delegation;
  const { panel, messages, customerPatch, globalPatch, changed } = brandingDraft(saved, editor, edits, delegation);
  const { name, accent, hideNameWithLogo, assets, loginTagline, footerText, links, email } = panel;
  const trimmed = name.trim();

  const [problem, setProblem] = useState<NameProblem | null>(null);
  const [linkProblems, setLinkProblems] = useState<Partial<Record<keyof BrandingLinks, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function clearOutcome() {
    setError(null);
    setNotice(null);
  }

  function edit(path: string, value: Edit | undefined) {
    clearOutcome();
    if (path === "name") setProblem(null);
    if (path.startsWith("links.")) setLinkProblems((prev) => ({ ...prev, [path.slice(6)]: undefined }));
    setEdits((prev) => {
      const next = { ...prev };
      const overridden = editor?.overrides.includes(path);
      if (value === undefined || (value === INHERIT && !overridden) || (overridden && value === fieldAt(saved, path))) delete next[path];
      else next[path] = value;
      return next;
    });
  }

  function fieldControls(path: string, label: string, fallback?: "default") {
    if (!editor) return null;
    const value = edits[path];
    const pending = value !== undefined && value !== APPROVE;
    const inherited = pending ? value === INHERIT : !editor.overrides.includes(path);
    const current = pending ? value : fieldAt(saved, path);
    const asset = path.startsWith("assets.");
    const optional = !["name", "accent", "hideNameWithLogo", "email.headerStyle", "email.showLogo"].includes(path);
    const cleared = !inherited && current === null;
    const clearLabel = fallback ? t.useDefault : t.hide;
    const clearedTag = fallback ? t.defaultValue : t.hidden;
    const approve = value === APPROVE ? t.approved : t.approve;
    return (
      <div className="flex flex-wrap items-center gap-1">
        <Tag>{inherited ? t.inherited : cleared ? clearedTag : t.customized}</Tag>
        {!inherited && (
          <Button type="button" size="sm" variant="link" aria-label={`${t.inherit} · ${label}`} onClick={() => edit(path, INHERIT)}>
            {t.inherit}
          </Button>
        )}
        {inherited && !asset && fieldAt(editor.global, path) !== null && (
          <Button type="button" size="sm" variant="link" aria-label={`${t.customize} · ${label}`}
            onClick={() => edit(path, fieldAt(editor.global, path) as string | boolean | null)}>
            {t.customize}
          </Button>
        )}
        {optional && !cleared && (!asset || current === null || value === INHERIT) && (
          <Button type="button" size="sm" variant="ghost" aria-label={`${clearLabel} · ${label}`} onClick={() => edit(path, null)}>
            {clearLabel}
          </Button>
        )}
        {admin && !pending && editor.ownerFields.includes(path) && (
          <Button type="button" size="sm" variant="outline" aria-label={`${approve} · ${label}`}
            onClick={() => edit(path, value === APPROVE ? undefined : APPROVE)}>
            {approve}
          </Button>
        )}
      </div>
    );
  }

  const choose = (next: typeof accent) => edit("accent", next);

  function validateLinks(candidate: BrandingLinks): Partial<Record<keyof BrandingLinks, string>> {
    const out: Partial<Record<keyof BrandingLinks, string>> = {};
    if (!BrandingEmailAddressSchema.safeParse(candidate.supportEmail).success) {
      out.supportEmail = t.emailInvalidError;
    }
    for (const key of ["supportUrl", "websiteUrl", "privacyUrl", "termsUrl"] as const) {
      if (!BrandingHttpsUrlSchema.safeParse(candidate[key]).success) {
        out[key] = t.urlInvalidError;
      }
    }
    return out;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || reading || !changed) return;
    setError(null);
    setNotice(null);

    const found = nameProblem(name);
    setProblem(found);
    if (found) {
      setTab("identity");
      // Focus moves to the name field so a screen reader announces it as invalid with its error description.
      nameInput.current?.focus();
      return;
    }

    const foundLinks = validateLinks(links);
    setLinkProblems(foundLinks);
    if (Object.keys(foundLinks).length > 0) {
      setTab("login");
      return;
    }

    const placeholderIssues = admin ? findBrandingPlaceholderIssues(messages) : [];
    if (placeholderIssues.length > 0) {
      setTab("email");
      const first = placeholderIssues[0]!;
      setError(format(t.placeholderErrors[first.reason], { name: first.placeholder }));
      return;
    }

    const parsed = customerPatch
      ? CustomerBrandingPatchSchema.safeParse(customerPatch)
      : BrandingInputSchema.safeParse(globalPatch);
    if (!parsed.success) {
      setError(errorMessage(m, "VALIDATION_ERROR"));
      return;
    }

    setBusy(true);
    try {
      const res = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(parsed.data),
      });
      const json = (await res.json().catch(() => null)) as
        | { data?: AdminBrandingDto; error?: { code?: string; details?: Array<{ reason?: string }> } }
        | null;
      if (res.ok && json?.data) {
        if (editor) {
          const schema = admin ? CustomerBrandingEditorDtoSchema : OwnerBrandingEditorDtoSchema;
          const next = schema.parse(json.data);
          setEditor(next);
          setSaved(hydrateInitial(next.branding));
        } else {
          setSaved(hydrateInitial(json.data));
        }
        setEdits({});
        setDelegation(undefined);
        setNotice(t.saved);
        router.refresh();
        return;
      }
      if (editor && res.status === 409) return setError(t.conflict);
      setError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  const describedBy = problem ? `${helpId} ${errorId}` : helpId;
  const panelPreview = (
    <Card>
      <CardHeader><CardTitle>{t.previewTitle}</CardTitle></CardHeader>
      <CardContent>
        <BrandingPreview name={trimmed} accent={accent} assets={assets} hideNameWithLogo={hideNameWithLogo} />
      </CardContent>
    </Card>
  );
  const loginPreview = (
    <Card>
      <CardHeader><CardTitle>{t.loginPreviewTitle}</CardTitle></CardHeader>
      <CardContent>
        <BrandingLoginPreview name={trimmed || saved.name} accent={accent} assets={assets} hideNameWithLogo={hideNameWithLogo}
          loginTagline={loginTagline} footerText={footerText} links={links} locale={loginLocale} />
      </CardContent>
    </Card>
  );

  return (
    <form className="space-y-6" onSubmit={save} noValidate>
      {customerName && <p className="text-body text-muted">{format(t.customerHelp, { name: customerName })}</p>}
      <fieldset disabled={busy || reading} className="min-w-0">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="h-auto flex-wrap">
            {identity && <TabsTrigger value="identity">{t.tabs.identity}</TabsTrigger>}
            {access && <TabsTrigger value="login">{t.tabs.login}</TabsTrigger>}
            {admin && <TabsTrigger value="email">{t.tabs.email}</TabsTrigger>}
            {admin && editor && <TabsTrigger value="domain">{t.permissions}</TabsTrigger>}
          </TabsList>

          {identity && <TabsContent value="identity" className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>{t.settingsTitle}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="space-y-1.5">
                  <Label htmlFor={nameId}>{t.nameLabel}</Label>
                  <Input
                    id={nameId}
                    ref={nameInput}
                    value={name}
                    maxLength={BRANDING_NAME_MAX}
                    autoComplete="off"
                    aria-invalid={problem ? true : undefined}
                    aria-describedby={describedBy}
                    onChange={(e) => edit("name", e.target.value)}
                  />
                  <div>
                    <p id={helpId} className="text-caption text-muted">
                      {t.nameHelp}
                    </p>
                    {/* Rendered empty from the start so a live region announcement fires reliably (WCAG 4.1.3). */}
                    <p id={errorId} role="status" aria-live="polite" className={cn("text-caption text-down", problem && "mt-1.5")}>
                      {problem ? format(t.nameErrors[problem], { max: BRANDING_NAME_MAX }) : null}
                    </p>
                  </div>
                  {fieldControls("name", t.nameLabel)}
                </div>

                <div className="space-y-1.5">
                  <p id={accentLabelId} className="text-label font-medium text-text-2">
                    {t.accentLabel}
                  </p>
                  <div role="radiogroup" aria-labelledby={accentLabelId} className="flex flex-wrap gap-2">
                    {BRANDING_ACCENT_KEYS.map((key, i) => {
                      const checked = key === accent;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="radio"
                          aria-checked={checked}
                          tabIndex={checked ? 0 : -1}
                          ref={(el) => {
                            swatches.current[i] = el;
                          }}
                          onClick={() => choose(key)}
                          onKeyDown={(e) => {
                            const next = accentIndexAfterKey(e.key, i, BRANDING_ACCENT_KEYS.length);
                            if (next === null) return;
                            e.preventDefault();
                            choose(BRANDING_ACCENT_KEYS[next]!);
                            swatches.current[next]?.focus();
                          }}
                          className={cn(
                            "flex items-center gap-2.5 rounded-md border bg-surface px-3 py-2 text-body text-foreground transition-colors hover:bg-hover",
                            FOCUS_RING,
                            checked ? "border-foreground" : "border-border-strong",
                          )}
                        >
                          <span aria-hidden className="flex h-5 w-10 shrink-0 overflow-hidden rounded-sm border border-border">
                            <span data-theme="light" data-accent={key} className="h-full w-1/2 bg-accent" />
                            <span data-theme="dark" data-accent={key} className="h-full w-1/2 bg-accent" />
                          </span>
                          {t.accents[key]}
                          {checked ? <Check aria-hidden className="size-4 shrink-0" /> : null}
                        </button>
                      );
                    })}
                  </div>
                  {fieldControls("accent", t.accentLabel)}
                </div>

                <div className="border-t border-border-soft pt-4">
                  <ToggleSwitch
                    id={`${idBase}-hideName`}
                    checked={hideNameWithLogo}
                    onChange={(next) => edit("hideNameWithLogo", next)}
                    label={t.hideNameLabel}
                    description={t.hideNameHelp}
                  />
                  {fieldControls("hideNameWithLogo", t.hideNameLabel)}
                </div>
              </CardContent>
            </Card>

            <BrandingAssetsPanel customer={!!editor} accent={accent} assets={assets} onAssetChange={edit} onReading={setReading}
              fieldControls={fieldControls} />
            {panelPreview}
            {!access && loginPreview}
          </TabsContent>}

          {access && <TabsContent value="login" className="space-y-6">
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <CardTitle>{t.loginCardTitle}</CardTitle>
                    <CardDescription>{t.loginCardHelp}</CardDescription>
                  </div>
                  <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5">
                    {(["it", "en"] as const).map((loc) => (
                      <Button
                        key={loc}
                        type="button"
                        size="sm"
                        variant={loginLocale === loc ? "default" : "ghost"}
                        onClick={() => setLoginLocale(loc)}
                      >
                        {loc === "it" ? t.localeIt : t.localeEn}
                      </Button>
                    ))}
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {([
                  ["loginTagline", t.loginTaglineLabel, t.loginTaglinePlaceholder, BRANDING_TAGLINE_MAX],
                  ["metaDescription", t.metaDescriptionLabel, t.metaDescriptionPlaceholder, BRANDING_META_DESCRIPTION_MAX],
                  ["footerText", t.footerTextLabel, t.footerTextPlaceholder, BRANDING_FOOTER_TEXT_MAX],
                ] as const).map(([field, label, placeholder, max]) => (
                  <div key={field} className="space-y-1.5">
                    <Label htmlFor={`${idBase}-${field}`}>{label}</Label>
                    <Input
                      id={`${idBase}-${field}`}
                      value={panel[field][loginLocale] ?? ""}
                      maxLength={max}
                      placeholder={placeholder}
                      onChange={(e) => edit(`${field}.${loginLocale}`, e.target.value.trim() ? e.target.value : null)}
                    />
                    {fieldControls(`${field}.${loginLocale}`, label)}
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>{t.linksCardTitle}</CardTitle>
                <CardDescription>{t.linksCardHelp}</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                {(
                  [
                    ["supportEmail", t.supportEmailLabel, "email", "support@example.com"],
                    ["supportUrl", t.supportUrlLabel, "url", "https://support.example.com"],
                    ["websiteUrl", t.websiteUrlLabel, "url", "https://example.com"],
                    ["privacyUrl", t.privacyUrlLabel, "url", "https://example.com/privacy"],
                    ["termsUrl", t.termsUrlLabel, "url", "https://example.com/terms"],
                  ] as const
                ).map(([key, label, type, placeholder]) => (
                  <div key={key} className="space-y-1.5">
                    <Label htmlFor={`${idBase}-${key}`}>{label}</Label>
                    <Input
                      id={`${idBase}-${key}`}
                      type={type}
                      value={links[key] ?? ""}
                      maxLength={BRANDING_URL_MAX}
                      placeholder={placeholder}
                      aria-invalid={linkProblems[key] ? true : undefined}
                      onChange={(e) => edit(`links.${key}`, e.target.value.trim() ? e.target.value : null)}
                    />
                    {fieldControls(`links.${key}`, label)}
                    {linkProblems[key] ? <p className="text-caption text-down">{linkProblems[key]}</p> : null}
                  </div>
                ))}
              </CardContent>
            </Card>

            {loginPreview}
            {!identity && panelPreview}
          </TabsContent>}

          {admin && <TabsContent value="email">
            <BrandingEmailPanel
              audience={editor ? "customer" : "server"}
              csrfToken={csrfToken}
              endpoint={endpoint}
              fieldControls={fieldControls}
              name={messages.name.trim() || saved.name}
              accent={messages.accent}
              assets={messages.assets}
              footerText={messages.footerText}
              links={messages.links}
              email={email}
              onInheritTemplate={editor ? (key) => {
                for (const path of new Set([...editor.overrides, ...Object.keys(edits)])) {
                  if (path.startsWith(`email.templates.${key}.`)) edit(path, INHERIT);
                }
              } : undefined}
              onEmailChange={(next) => {
                setEdits((prev) => ({ ...prev, ...emailEdits(email, next) }));
                clearOutcome();
              }}
              hasUnsavedChanges={changed}
              mailConfigured={mailConfigured}
              adminEmail={adminEmail}
            />
          </TabsContent>}

          {admin && editor && permissions && <TabsContent value="domain" className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>{t.delegationTitle}</CardTitle>
                <CardDescription>{t.delegationHelp}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {(["identity", "access"] as const).map((section) => (
                  <ToggleSwitch key={section} id={`${idBase}-delegate-${section}`} checked={permissions[section]}
                    label={section === "identity" ? t.tabs.identity : t.tabs.login}
                    onChange={(checked) => {
                      const next = { ...permissions, [section]: checked };
                      const original = editor.delegation;
                      setDelegation(next.access === original.access && next.identity === original.identity ? undefined : next);
                      clearOutcome();
                    }} />
                ))}
              </CardContent>
            </Card>
            <BrandingDomainPanel initial={currentDomain} onChange={setCurrentDomain} endpoint={endpoint} csrfToken={csrfToken} />
          </TabsContent>}
        </Tabs>
      </fieldset>

      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {notice ? (
        <Alert variant="ok" role="status">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      ) : null}

      <Button type="submit" disabled={busy || reading || !changed}>
        {busy ? t.saving : t.save}
      </Button>
    </form>
  );
}
