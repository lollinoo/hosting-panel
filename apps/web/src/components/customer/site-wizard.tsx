"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "@/components/customer/visit-path";
import {
  CreateManagedSiteInputSchema,
  DEFAULT_PHP_VERSION,
  PHP_VERSION_PARAMETER_KEY,
  SITE_ADMIN_USER_MAX,
  SITE_ADMIN_USER_MIN,
  SITE_ADMIN_USER_PATTERN,
  SITE_NAME_MAX,
  SITE_TEMPLATE_STRING_PARAMETER_MAX,
  SITE_TITLE_MAX,
  SUPPORTED_PHP_VERSIONS,
  SiteDomainSchema,
  suggestWwwPair,
  type CustomerSiteTypeDto,
} from "@hosting-panel/contracts";
import { Eye, EyeOff } from "lucide-react";
import { RoutePasswordSuggest } from "@/components/app-stacks/route-password-suggest";
import { WizardSteps, type WizardStep } from "@/components/app-stacks/wizard-steps";
import {
  SiteFormField,
  adminUserRule,
  buildParameterValues,
  shownSiteParameterValue,
  type SiteFormBody,
  type SiteParameterInputs,
  type SiteTypeParameter,
} from "@/components/customer/site-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";

export type SiteWizardValues = {
  name: string;
  domain: string;
  title: string;
  adminUser: string;
  adminEmail: string;
  adminPassword: string;
};

export type SiteWizardSubmitResult =
  | { ok: true }
  | { ok: false; error: string | null; fieldErrors: Record<string, string>; unknown?: boolean };

const CONFIGURE_FIELDS = new Set(["name", "title", "adminUser", "adminEmail", "adminPassword", "phpVersion", "hostId", "nodePoolId"]);

/** Which step owns the first refused field: configure fields take priority, else domain. */
export function siteWizardErrorStep(fieldErrors: Readonly<Record<string, string>>): Extract<WizardStep, "configure" | "domains"> | null {
  const keys = Object.keys(fieldErrors);
  if (keys.some((key) => CONFIGURE_FIELDS.has(key) || key.startsWith("param:"))) return "configure";
  if (keys.includes("domain")) return "domains";
  return null;
}

/** Addresses shown in the review step: the entered address plus its www/apex pair when enabled. */
export function siteSummaryDomains(domain: string, includeWww: boolean): string[] {
  const clean = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!clean) return [];
  if (!includeWww) return [clean];
  const apex = clean.replace(/^www\./, "");
  const pair = clean.startsWith("www.") ? apex : `www.${apex}`;
  return pair && pair !== clean ? [clean, pair] : [clean];
}

/** Validates the Configure step fields against the same contract rules the API enforces. */
export function validateSiteConfigureStep(
  m: Messages,
  v: Omit<SiteWizardValues, "domain">,
  options: readonly SiteTypeParameter[],
  inputs: SiteParameterInputs,
): Record<string, string> {
  const t = m.site.create;
  const w = m.apps.wizard;
  const errors: Record<string, string> = {};

  if (!v.name.trim()) errors.name = w.required;
  else if (!CreateManagedSiteInputSchema.shape.name.safeParse(v.name).success) errors.name = format(t.nameInvalid, { max: SITE_NAME_MAX });

  if (!v.title.trim()) errors.title = w.required;
  else if (!CreateManagedSiteInputSchema.shape.title.safeParse(v.title.trim()).success) errors.title = format(t.titleInvalid, { max: SITE_TITLE_MAX });

  if (!v.adminUser.trim()) errors.adminUser = w.required;
  else if (!CreateManagedSiteInputSchema.shape.adminUser.safeParse(v.adminUser).success) errors.adminUser = adminUserRule(t.adminUserHint);

  if (!v.adminEmail.trim()) errors.adminEmail = w.required;
  else if (!CreateManagedSiteInputSchema.shape.adminEmail.safeParse(v.adminEmail.trim()).success) errors.adminEmail = t.fieldInvalid;

  if (!v.adminPassword) errors.adminPassword = w.required;
  else if (!CreateManagedSiteInputSchema.shape.adminPassword.safeParse(v.adminPassword).success) errors.adminPassword = t.passwordHint;

  for (const p of options) {
    if (p.key === PHP_VERSION_PARAMETER_KEY || p.type !== "integer") continue;
    const shown = shownSiteParameterValue(p, inputs);
    const text = String(shown).trim();
    if (text === "") continue;
    if (!/^-?\d+$/.test(text)) {
      errors[`param:${p.key}`] = t.fieldInvalid;
      continue;
    }
    const n = Number(text);
    if (!Number.isSafeInteger(n) || (p.min !== undefined && n < p.min) || (p.max !== undefined && n > p.max)) {
      errors[`param:${p.key}`] = t.fieldInvalid;
    }
  }

  return errors;
}

/** Validates the Domains step against the API's hostname schema. */
export function validateSiteDomainsStep(m: Messages, domain: string): Record<string, string> {
  if (!domain.trim()) return { domain: m.apps.wizard.required };
  if (!SiteDomainSchema.safeParse(domain).success) return { domain: m.apps.wizard.domainInvalid };
  return {};
}

/**
 * Multi-step WordPress creation wizard aligned with AppWizard (`choose` -> `configure` -> `domains` -> `review` -> `install`).
 * The caller owns the HTTP request, idempotency key and redirect.
 */
export function SiteWizard({
  onSubmit,
  siteType = null,
  siteTypeChooser,
  extraConfigureFields,
  extraSummaryRows,
  backHref = "/apps/new",
  appsHref = "/apps",
  initialDomain = "",
}: {
  onSubmit: (body: SiteFormBody) => Promise<SiteWizardSubmitResult>;
  /** The customer's pick; without one the form uses every supported PHP version and no options. */
  siteType?: CustomerSiteTypeDto | null;
  /** Optional site-type selector shown at the top of the Configure step when multiple WordPress types exist. */
  siteTypeChooser?: ReactNode;
  /** Optional fields placed at the top of the Configure step (for example the customer selector in admin). */
  extraConfigureFields?: ReactNode;
  /** Optional `<dt>`/`<dd>` rows prepended to the Review summary. */
  extraSummaryRows?: ReactNode;
  /** Where Back from the Configure step goes. */
  backHref?: string;
  /** Where the list link goes when a submission's outcome is unknown. */
  appsHref?: string;
  initialDomain?: string;
}) {
  const m = useMessages();
  const t = m.site.create;
  const w = m.apps.wizard;

  const [step, setStep] = useState<WizardStep>("configure");
  const [v, setV] = useState<SiteWizardValues>({
    name: "",
    domain: initialDomain,
    title: "",
    adminUser: "",
    adminEmail: "",
    adminPassword: "",
  });
  const [php, setPhp] = useState<string | null>(null);
  const [show, setShow] = useState(false);
  const [wwwChoice, setWwwChoice] = useState<boolean | null>(null);
  const [inputs, setInputs] = useState<SiteParameterInputs>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const passwordRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (passwordRef.current) passwordRef.current.value = "";
    };
  }, []);

  const domainName = v.domain.trim().toLowerCase();
  const includeWww = wwwChoice ?? suggestWwwPair(domainName);
  const phpVersions: readonly string[] = siteType ? siteType.phpVersions : SUPPORTED_PHP_VERSIONS;
  const phpDefault = siteType ? (siteType.defaultPhpVersion ?? phpVersions[0]) : DEFAULT_PHP_VERSION;
  const phpChoice = phpVersions.length > 1;
  const effectivePhp = php !== null && phpVersions.includes(php) ? php : phpDefault;
  const options = (siteType?.parameters ?? []).filter((p) => p.key !== PHP_VERSION_PARAMETER_KEY);
  const view: WizardStep = unknown ? "install" : step;

  const clearFieldError = (key: string) => {
    if (!fieldErrors[key]) return;
    const next = { ...fieldErrors };
    delete next[key];
    setFieldErrors(next);
  };

  const setField = <K extends keyof SiteWizardValues>(key: K, value: SiteWizardValues[K]) => {
    setV((prev) => ({ ...prev, [key]: value }));
    clearFieldError(key);
  };

  const setInput = (key: string, value: string | boolean) => {
    setInputs((prev) => ({ ...prev, [key]: value }));
    clearFieldError(`param:${key}`);
  };

  const buildBody = (): SiteFormBody => ({
    ...v,
    name: v.name.trim(),
    domain: domainName,
    title: v.title.trim(),
    adminUser: v.adminUser.trim(),
    adminEmail: v.adminEmail.trim(),
    ...(phpChoice ? { phpVersion: effectivePhp } : {}),
    includeWww,
    ...(options.length > 0 ? { parameters: buildParameterValues(options, inputs) } : {}),
  });

  async function runInstall() {
    setSubmitting(true);
    setError(null);
    setFieldErrors({});
    setStep("install");
    try {
      const result = await onSubmit(buildBody());
      if (result.ok) return;
      setUnknown(Boolean(result.unknown));
      setError(result.error);
      setFieldErrors(result.fieldErrors);
      if (!result.unknown) {
        const target = siteWizardErrorStep(result.fieldErrors);
        if (target) setStep(target);
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (view === "configure") {
      const errors = validateSiteConfigureStep(m, v, options, inputs);
      setFieldErrors(errors);
      setError(null);
      if (Object.keys(errors).length > 0) return;
      setShow(false);
      setStep("domains");
      return;
    }
    if (view === "domains") {
      const errors = validateSiteDomainsStep(m, v.domain);
      setFieldErrors(errors);
      setError(null);
      if (Object.keys(errors).length > 0) return;
      setStep("review");
      return;
    }
    if (view === "review" || (view === "install" && error)) {
      void runInstall();
    }
  }

  const field = (
    key: keyof SiteWizardValues,
    label: string,
    extra: { type?: string; inputMode?: "url"; hint?: string; autoComplete?: string; minLength?: number; maxLength?: number; pattern?: string } = {},
  ) => (
    <SiteFormField forId={`site-${key}`} label={label} help={extra.hint} error={fieldErrors[key]}>
      <Input
        id={`site-${key}`}
        type={extra.type ?? "text"}
        inputMode={extra.inputMode}
        autoComplete={extra.autoComplete ?? "off"}
        minLength={extra.minLength}
        maxLength={extra.maxLength}
        pattern={extra.pattern}
        value={v[key]}
        onChange={(e) => setField(key, e.target.value)}
        required
        aria-invalid={fieldErrors[key] ? true : undefined}
        aria-describedby={fieldErrors[key] || extra.hint ? `site-${key}-note` : undefined}
      />
    </SiteFormField>
  );

  const summaryDomains = siteSummaryDomains(v.domain, includeWww);
  const summary = (
    <dl className="grid gap-x-6 gap-y-2 text-body sm:grid-cols-[auto_1fr]">
      {extraSummaryRows}
      <dt className="font-medium text-foreground">{t.name}</dt>
      <dd>{v.name.trim()}</dd>
      {siteType && (
        <>
          <dt className="font-medium text-foreground">{t.siteTypeLabel}</dt>
          <dd>{siteType.name}</dd>
        </>
      )}
      <dt className="font-medium text-foreground">{t.siteTitle}</dt>
      <dd>{v.title.trim()}</dd>
      <dt className="font-medium text-foreground">{t.adminUser}</dt>
      <dd>{v.adminUser.trim()}</dd>
      <dt className="font-medium text-foreground">{t.adminEmail}</dt>
      <dd>{v.adminEmail.trim()}</dd>
      <dt className="font-medium text-foreground">{t.adminPassword}</dt>
      <dd>{w.secretSet}</dd>
      <dt className="font-medium text-foreground">{t.domain}</dt>
      <dd>
        {summaryDomains.length <= 1 ? (
          summaryDomains[0] ?? ""
        ) : (
          <ul>
            {summaryDomains.map((host) => (
              <li key={host}>{host}</li>
            ))}
          </ul>
        )}
      </dd>
      {phpChoice && effectivePhp && (
        <>
          <dt className="font-medium text-foreground">{t.phpVersion}</dt>
          <dd>{effectivePhp}</dd>
        </>
      )}
      {options.map((p) => {
        const shown = shownSiteParameterValue(p, inputs);
        const display = p.type === "boolean" ? String(shown === true) : String(shown).trim() || (p.default === undefined ? "" : String(p.default));
        if (display === "") return null;
        return (
          <Fragment key={p.key}>
            <dt className="font-medium text-foreground">{p.label}</dt>
            <dd>{display}</dd>
          </Fragment>
        );
      })}
    </dl>
  );

  return (
    <div className="space-y-6">
      <WizardSteps current={view} />
      <form onSubmit={handleSubmit} noValidate className="space-y-6">
        <section aria-labelledby="site-step-title" className="space-y-4">
          <h2 id="site-step-title" className="text-section font-semibold text-foreground">
            {w.step[view]}
          </h2>

          {view === "configure" && (
            <>
              {extraConfigureFields}
              {siteTypeChooser}
              {field("name", t.name, { maxLength: SITE_NAME_MAX, hint: w.nameHint })}
              {field("title", t.siteTitle, { maxLength: SITE_TITLE_MAX })}
              {field("adminUser", t.adminUser, {
                autoComplete: "off",
                hint: adminUserRule(t.adminUserHint),
                minLength: SITE_ADMIN_USER_MIN,
                maxLength: SITE_ADMIN_USER_MAX,
                pattern: SITE_ADMIN_USER_PATTERN,
              })}
              {field("adminEmail", t.adminEmail, { type: "email" })}
              <SiteFormField forId="site-adminPassword" label={t.adminPassword} help={t.passwordHint} error={fieldErrors.adminPassword}>
                <div className="space-y-2">
                  <div className="flex gap-2">
                    <Input
                      ref={passwordRef}
                      id="site-adminPassword"
                      type={show ? "text" : "password"}
                      autoComplete="new-password"
                      spellCheck={false}
                      minLength={12}
                      maxLength={128}
                      value={v.adminPassword}
                      onChange={(e) => setField("adminPassword", e.target.value)}
                      required
                      aria-invalid={fieldErrors.adminPassword ? true : undefined}
                      aria-describedby="site-adminPassword-note"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="shrink-0"
                      onClick={() => setShow(!show)}
                      aria-label={show ? t.hidePassword : t.showPassword}
                    >
                      {show ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                    </Button>
                  </div>
                  <RoutePasswordSuggest
                    id="site-adminPassword"
                    fieldRef={passwordRef}
                    busy={submitting}
                    suggestedText={t.passwordSuggested}
                    onSuggest={() => {
                      setV((prev) => ({ ...prev, adminPassword: passwordRef.current?.value ?? "" }));
                      setShow(true);
                      clearFieldError("adminPassword");
                    }}
                  />
                </div>
              </SiteFormField>
              {options.length > 0 && (
                <div className="space-y-4">
                  <h3 className="text-body font-semibold text-foreground">{t.options}</h3>
                  {options.map((p) => {
                    const id = `site-param-${p.key}`;
                    const shown = shownSiteParameterValue(p, inputs);
                    const fieldError = fieldErrors[`param:${p.key}`];
                    const describedBy = fieldError ? `${id}-note` : undefined;
                    return (
                      <SiteFormField key={p.key} forId={id} label={p.type === "boolean" ? undefined : p.label} error={fieldError}>
                        {p.type === "boolean" ? (
                          <label className="flex items-center gap-2 text-body text-foreground">
                            <input id={id} type="checkbox" checked={shown === true} onChange={(e) => setInput(p.key, e.target.checked)} aria-describedby={describedBy} />
                            {p.label}
                          </label>
                        ) : p.type === "enum" ? (
                          <NativeSelect id={id} value={String(shown)} onChange={(e) => setInput(p.key, e.target.value)} aria-describedby={describedBy}>
                            {(p.options ?? []).map((o) => (
                              <option key={o} value={o}>
                                {o}
                              </option>
                            ))}
                          </NativeSelect>
                        ) : (
                          <Input
                            id={id}
                            type={p.type === "integer" ? "number" : "text"}
                            {...(p.type === "integer" ? { min: p.min, max: p.max, step: 1 } : { maxLength: SITE_TEMPLATE_STRING_PARAMETER_MAX })}
                            autoComplete="off"
                            value={String(shown)}
                            onChange={(e) => setInput(p.key, e.target.value)}
                            aria-invalid={fieldError ? true : undefined}
                            aria-describedby={describedBy}
                          />
                        )}
                      </SiteFormField>
                    );
                  })}
                </div>
              )}
              {phpChoice && (
                <Disclosure summary={t.advanced} defaultOpen={Boolean(fieldErrors.phpVersion)}>
                  <div className="pt-3">
                    <SiteFormField forId="site-php" label={t.phpVersion} error={fieldErrors.phpVersion}>
                      <NativeSelect
                        id="site-php"
                        value={effectivePhp}
                        onChange={(e) => {
                          setPhp(e.target.value);
                          clearFieldError("phpVersion");
                        }}
                        aria-invalid={fieldErrors.phpVersion ? true : undefined}
                        aria-describedby={fieldErrors.phpVersion ? "site-php-note" : undefined}
                      >
                        {phpVersions.map((p) => (
                          <option key={p} value={p}>
                            {p === phpDefault ? `${p} (${t.recommended})` : p}
                          </option>
                        ))}
                      </NativeSelect>
                    </SiteFormField>
                  </div>
                </Disclosure>
              )}
            </>
          )}

          {view === "domains" && (
            <>
              {field("domain", t.domain, { inputMode: "url", hint: t.domainHint })}
              <label className="flex items-center gap-2 text-body text-foreground">
                <input id="site-includeWww" type="checkbox" checked={includeWww} onChange={(e) => setWwwChoice(e.target.checked)} />
                {t.alsoWww.replace("{domain}", domainName.replace(/^www\./, "") || "…")}
              </label>
            </>
          )}

          {view === "review" && summary}
          {unknown && summary}
        </section>

        <p aria-live="polite" className="text-body text-muted">
          {submitting ? w.installing : null}
        </p>

        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap gap-2">
          {unknown ? (
            <Button asChild variant="outline">
              <Link href={appsHref}>{w.appsLink}</Link>
            </Button>
          ) : view === "configure" ? (
            <Button asChild variant="outline">
              <Link href={backHref}>{w.back}</Link>
            </Button>
          ) : view === "domains" ? (
            <Button type="button" variant="outline" disabled={submitting} onClick={() => setStep("configure")}>
              {w.back}
            </Button>
          ) : view === "review" ? (
            <Button type="button" variant="outline" disabled={submitting} onClick={() => setStep("domains")}>
              {w.back}
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={submitting} onClick={() => setStep("review")}>
              {w.back}
            </Button>
          )}

          {view === "review" ? (
            <Button type="submit" disabled={submitting}>
              {w.install}
            </Button>
          ) : view === "install" ? (
            error && (
              <Button type="submit" disabled={submitting}>
                {w.retry}
              </Button>
            )
          ) : (
            <Button type="submit" disabled={submitting}>
              {w.next}
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
