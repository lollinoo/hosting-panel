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
  type AdminBrandingDto,
  type BrandingAccent,
  type BrandingAssetsMap,
  type BrandingEmailConfig,
  type BrandingInput,
  type BrandingLinks,
  type BrandingLocale,
  type LocalizedBrandingText,
} from "@hosting-panel/contracts";
import { BrandingAssetsPanel } from "@/components/admin/branding-assets-panel";
import { BrandingEmailPanel } from "@/components/admin/branding-email-panel";
import { BrandingLoginPreview } from "@/components/admin/branding-login-preview";
import { BrandingPreview } from "@/components/admin/branding-preview";
import { Alert, AlertDescription } from "@/components/ui/alert";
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

type InitialBranding = {
  readonly name: string;
  readonly accent: BrandingAccent;
  readonly hideNameWithLogo?: boolean;
  readonly assets?: BrandingAssetsMap;
  readonly loginTagline?: LocalizedBrandingText;
  readonly metaDescription?: LocalizedBrandingText;
  readonly footerText?: LocalizedBrandingText;
  readonly links?: BrandingLinks;
  readonly email?: BrandingEmailConfig;
};

function hydrateInitial(raw: InitialBranding): AdminBrandingDto {
  const base = cloneDefaultAdminBranding();
  return {
    name: raw.name,
    accent: raw.accent,
    hideNameWithLogo: raw.hideNameWithLogo ?? base.hideNameWithLogo,
    assets: raw.assets ?? base.assets,
    loginTagline: raw.loginTagline ?? base.loginTagline,
    metaDescription: raw.metaDescription ?? base.metaDescription,
    footerText: raw.footerText ?? base.footerText,
    links: raw.links ?? base.links,
    email: raw.email ?? base.email,
  };
}

function toSavePayload(state: {
  name: string;
  accent: BrandingAccent;
  hideNameWithLogo: boolean;
  loginTagline: LocalizedBrandingText;
  metaDescription: LocalizedBrandingText;
  footerText: LocalizedBrandingText;
  links: BrandingLinks;
  email: BrandingEmailConfig;
}): BrandingInput {
  return {
    name: state.name.trim(),
    accent: state.accent,
    hideNameWithLogo: state.hideNameWithLogo,
    loginTagline: state.loginTagline,
    metaDescription: state.metaDescription,
    footerText: state.footerText,
    links: state.links,
    email: state.email,
  };
}

/**
 * The 3-tab Branding workspace (`Identity & Look`, `Sign-in & Footer`, `Email & Templates`):
 * manages panel identity, accent colour, raster logos/favicon, login/footer metadata, and
 * structured email templates with live previews and test delivery.
 */
export function BrandingForm({
  csrfToken,
  initial,
  mailConfigured = false,
  adminEmail = "",
}: {
  csrfToken: string;
  initial: InitialBranding;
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

  const hydrated = hydrateInitial(initial);
  const [saved, setSaved] = useState<AdminBrandingDto>(hydrated);
  const [tab, setTab] = useState<"identity" | "login" | "email">("identity");
  const [loginLocale, setLoginLocale] = useState<BrandingLocale>("it");

  const [name, setName] = useState(hydrated.name);
  const [accent, setAccent] = useState<BrandingAccent>(hydrated.accent);
  const [hideNameWithLogo, setHideNameWithLogo] = useState(hydrated.hideNameWithLogo);
  const [assets, setAssets] = useState<BrandingAssetsMap>(hydrated.assets);
  const [loginTagline, setLoginTagline] = useState<LocalizedBrandingText>(hydrated.loginTagline);
  const [metaDescription, setMetaDescription] = useState<LocalizedBrandingText>(hydrated.metaDescription);
  const [footerText, setFooterText] = useState<LocalizedBrandingText>(hydrated.footerText);
  const [links, setLinks] = useState<BrandingLinks>(hydrated.links);
  const [email, setEmail] = useState<BrandingEmailConfig>(hydrated.email);

  const [problem, setProblem] = useState<NameProblem | null>(null);
  const [linkProblems, setLinkProblems] = useState<Partial<Record<keyof BrandingLinks, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const currentPayload = toSavePayload({
    name,
    accent,
    hideNameWithLogo,
    loginTagline,
    metaDescription,
    footerText,
    links,
    email,
  });
  const savedPayload = toSavePayload(saved);
  const changed = JSON.stringify(currentPayload) !== JSON.stringify(savedPayload);

  // Any edit takes the last outcome away: the notice would no longer be true, and the error is about the earlier choice.
  const clearOutcome = () => {
    setError(null);
    setNotice(null);
  };

  const choose = (next: BrandingAccent) => {
    setAccent(next);
    clearOutcome();
  };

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
    if (busy) return;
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

    const placeholderIssues = findBrandingPlaceholderIssues({ links, email });
    if (placeholderIssues.length > 0) {
      setTab("email");
      const first = placeholderIssues[0]!;
      setError(format(t.placeholderErrors[first.reason], { name: first.placeholder }));
      return;
    }

    const parsed = BrandingInputSchema.safeParse(currentPayload);
    if (!parsed.success) {
      setError(errorMessage(m, "VALIDATION_ERROR"));
      return;
    }

    setBusy(true);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(parsed.data),
      });
      const json = (await res.json().catch(() => null)) as
        | { data?: AdminBrandingDto; error?: { code?: string; details?: Array<{ reason?: string }> } }
        | null;
      if (res.ok) {
        const nextSaved = json?.data ? hydrateInitial(json.data) : hydrateInitial({ ...saved, ...parsed.data, assets });
        setSaved(nextSaved);
        setName(nextSaved.name);
        setAccent(nextSaved.accent);
        setHideNameWithLogo(nextSaved.hideNameWithLogo);
        setAssets(nextSaved.assets);
        setLoginTagline(nextSaved.loginTagline);
        setMetaDescription(nextSaved.metaDescription);
        setFooterText(nextSaved.footerText);
        setLinks(nextSaved.links);
        setEmail(nextSaved.email);
        setNotice(t.saved);
        router.refresh();
        return;
      }
      setError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  const describedBy = problem ? `${helpId} ${errorId}` : helpId;

  return (
    <form className="space-y-6" onSubmit={save} noValidate>
      <Tabs value={tab} onValueChange={(v) => setTab(v as "identity" | "login" | "email")}>
        <TabsList>
          <TabsTrigger value="identity">{t.tabs.identity}</TabsTrigger>
          <TabsTrigger value="login">{t.tabs.login}</TabsTrigger>
          <TabsTrigger value="email">{t.tabs.email}</TabsTrigger>
        </TabsList>

        <TabsContent value="identity" className="space-y-6">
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
                  onChange={(e) => {
                    setName(e.target.value);
                    setProblem(null);
                    clearOutcome();
                  }}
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
              </div>

              <div className="border-t border-border-soft pt-4">
                <ToggleSwitch
                  id={`${idBase}-hideName`}
                  checked={hideNameWithLogo}
                  onChange={(next) => {
                    setHideNameWithLogo(next);
                    clearOutcome();
                  }}
                  label={t.hideNameLabel}
                  description={t.hideNameHelp}
                />
              </div>
            </CardContent>
          </Card>

          <BrandingAssetsPanel
            csrfToken={csrfToken}
            accent={accent}
            assets={assets}
            onAssetsChange={(nextAssets) => {
              setAssets(nextAssets);
              setSaved((prev) => ({ ...prev, assets: nextAssets }));
            }}
          />

          <Card>
            <CardHeader>
              <CardTitle>{t.previewTitle}</CardTitle>
            </CardHeader>
            <CardContent>
              <BrandingPreview name={trimmed} accent={accent} assets={assets} hideNameWithLogo={hideNameWithLogo} />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="login" className="space-y-6">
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
              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-tagline`}>{t.loginTaglineLabel}</Label>
                <Input
                  id={`${idBase}-tagline`}
                  value={loginTagline[loginLocale] ?? ""}
                  maxLength={BRANDING_TAGLINE_MAX}
                  placeholder={t.loginTaglinePlaceholder}
                  onChange={(e) => {
                    const val = e.target.value.trim() === "" ? null : e.target.value;
                    setLoginTagline((prev) => ({ ...prev, [loginLocale]: val }));
                    clearOutcome();
                  }}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-metaDesc`}>{t.metaDescriptionLabel}</Label>
                <Input
                  id={`${idBase}-metaDesc`}
                  value={metaDescription[loginLocale] ?? ""}
                  maxLength={BRANDING_META_DESCRIPTION_MAX}
                  placeholder={t.metaDescriptionPlaceholder}
                  onChange={(e) => {
                    const val = e.target.value.trim() === "" ? null : e.target.value;
                    setMetaDescription((prev) => ({ ...prev, [loginLocale]: val }));
                    clearOutcome();
                  }}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-footerText`}>{t.footerTextLabel}</Label>
                <Input
                  id={`${idBase}-footerText`}
                  value={footerText[loginLocale] ?? ""}
                  maxLength={BRANDING_FOOTER_TEXT_MAX}
                  placeholder={t.footerTextPlaceholder}
                  onChange={(e) => {
                    const val = e.target.value.trim() === "" ? null : e.target.value;
                    setFooterText((prev) => ({ ...prev, [loginLocale]: val }));
                    clearOutcome();
                  }}
                />
              </div>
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
                    onChange={(e) => {
                      const val = e.target.value.trim() === "" ? null : e.target.value;
                      setLinks((prev) => ({ ...prev, [key]: val }));
                      setLinkProblems((prev) => ({ ...prev, [key]: undefined }));
                      clearOutcome();
                    }}
                  />
                  {linkProblems[key] ? <p className="text-caption text-down">{linkProblems[key]}</p> : null}
                </div>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t.loginPreviewTitle}</CardTitle>
            </CardHeader>
            <CardContent>
              <BrandingLoginPreview
                name={trimmed || saved.name}
                accent={accent}
                assets={assets}
                hideNameWithLogo={hideNameWithLogo}
                loginTagline={loginTagline}
                footerText={footerText}
                links={links}
                locale={loginLocale}
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="email">
          <BrandingEmailPanel
            csrfToken={csrfToken}
            name={trimmed || saved.name}
            accent={accent}
            assets={assets}
            footerText={footerText}
            links={links}
            email={email}
            onEmailChange={(next) => {
              setEmail(next);
              clearOutcome();
            }}
            hasUnsavedChanges={changed}
            mailConfigured={mailConfigured}
            adminEmail={adminEmail}
          />
        </TabsContent>
      </Tabs>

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

      <Button type="submit" disabled={busy || !changed}>
        {busy ? t.saving : t.save}
      </Button>
    </form>
  );
}
