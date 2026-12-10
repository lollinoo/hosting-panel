"use client";

import { useState } from "react";
import {
  DEFAULT_PHP_VERSION,
  PHP_VERSION_PARAMETER_KEY,
  SITE_ADMIN_USER_MAX,
  SITE_ADMIN_USER_MIN,
  SITE_ADMIN_USER_PATTERN,
  SITE_NAME_MAX,
  SITE_TEMPLATE_STRING_PARAMETER_MAX,
  SITE_TITLE_MAX,
  SUPPORTED_PHP_VERSIONS,
  suggestWwwPair,
  type CreateManagedSiteInput,
  type CustomerSiteTypeDto,
} from "@hosting-panel/contracts";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { NativeSelect } from "@/components/ui/native-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** phpVersion is absent when the site type offers no PHP choice: the API then uses the type's own. */
export type SiteFormBody = Omit<CreateManagedSiteInput, "phpVersion" | "includeWww"> & { phpVersion?: string; includeWww: boolean };

export type SiteTypeParameter = CustomerSiteTypeDto["parameters"][number];
export type SiteParameterInputs = Readonly<Record<string, string | boolean>>;

/** The field errors this form can show; an option's is `param:<key>`. A refusal naming any other field needs a sentence of its own. */
export const SITE_FORM_FIELDS: readonly string[] = ["name", "domain", "title", "adminUser", "adminEmail", "adminPassword", "phpVersion"];

/**
 * What a control shows for an option: what the customer typed, else the default, else an empty control. Own keys only: an option may be
 * named `constructor` or `__proto__`. What was typed for another site type's option of the same key counts only if this option can take it
 * (a number option: whatever a number field can hold, untrimmed, so the browser still blocks a decimal itself).
 */
export const shownSiteParameterValue = (p: SiteTypeParameter, inputs: SiteParameterInputs): string | number | boolean => {
  const typed = Object.hasOwn(inputs, p.key) ? inputs[p.key] : undefined;
  const fits =
    p.type === "boolean"
      ? typeof typed === "boolean"
      : typeof typed === "string" && (p.type === "enum" ? (p.options?.includes(typed) ?? false) : p.type !== "integer" || /^(-?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?)?$/.test(typed));
  return (fits ? typed : undefined) ?? p.default ?? (p.type === "boolean" ? false : p.type === "enum" ? (p.options?.[0] ?? "") : "");
};

/** The values to send: what the controls show, converted to the option's type; a blank one falls back to the default, or is omitted without one. */
export function buildParameterValues(defs: readonly SiteTypeParameter[], inputs: SiteParameterInputs): { key: string; value: string | number | boolean }[] {
  const entries: { key: string; value: string | number | boolean }[] = [];
  for (const p of defs) {
    // The PHP version travels as phpVersion, never as an option.
    if (p.key === PHP_VERSION_PARAMETER_KEY) continue;
    const shown = shownSiteParameterValue(p, inputs);
    if (p.type === "boolean") {
      entries.push({ key: p.key, value: shown === true });
      continue;
    }
    const text = String(shown).trim() || (p.default === undefined ? "" : String(p.default));
    if (text !== "") entries.push({ key: p.key, value: p.type === "integer" ? Number(text) : text });
  }
  return entries;
}

/** The administrator user name rule in words: the limits are the schema's own. */
export const adminUserRule = (sentence: string): string => format(sentence, { min: SITE_ADMIN_USER_MIN, max: SITE_ADMIN_USER_MAX });

/** A field of the form: the label above the control, and under it the error, which takes the place of the help. */
export function SiteFormField({ forId: id, label, help, error, children }: { forId: string; label?: React.ReactNode; help?: string; error?: string; children: React.ReactNode }) {
  const note = error ?? help;
  return (
    <div>
      {label ? (
        <Label htmlFor={id} className="mb-1.5 block">
          {label}
        </Label>
      ) : null}
      {children}
      {note ? (
        <p id={`${id}-note`} className={error ? "mt-1.5 text-caption text-down" : "mt-1.5 text-caption text-muted"}>
          {note}
        </p>
      ) : null}
    </div>
  );
}

/** Shared by the customer page and the administrator dialog; the caller owns submission and errors. */
export function SiteForm({
  onSubmit,
  submitting,
  fieldErrors = {},
  extraFields,
  initialDomain = "",
  siteType = null,
}: {
  onSubmit: (body: SiteFormBody) => void;
  submitting: boolean;
  fieldErrors?: Partial<Record<string, string>>;
  extraFields?: React.ReactNode;
  initialDomain?: string;
  /** The customer's pick; without one the form is the legacy one (every supported PHP version, no options). */
  siteType?: CustomerSiteTypeDto | null;
}) {
  const t = useMessages().site.create;
  const [v, setV] = useState({ name: "", domain: initialDomain, title: "", adminUser: "", adminEmail: "", adminPassword: "" });
  const [php, setPhp] = useState<string | null>(null); // null = the default of the site type
  const [show, setShow] = useState(false);
  const [wwwChoice, setWwwChoice] = useState<boolean | null>(null); // null = follow the suggestion
  const [inputs, setInputs] = useState<SiteParameterInputs>({});
  const domainName = v.domain.trim().toLowerCase();
  const includeWww = wwwChoice ?? suggestWwwPair(domainName);
  const phpVersions: readonly string[] = siteType ? siteType.phpVersions : SUPPORTED_PHP_VERSIONS;
  const phpDefault = siteType ? (siteType.defaultPhpVersion ?? phpVersions[0]) : DEFAULT_PHP_VERSION;
  const phpChoice = phpVersions.length > 1;
  // A pick that the newly chosen site type does not offer falls back to its default.
  const effectivePhp = php !== null && phpVersions.includes(php) ? php : phpDefault;
  const options = (siteType?.parameters ?? []).filter((p) => p.key !== PHP_VERSION_PARAMETER_KEY);
  const setInput = (key: string, value: string | boolean) => setInputs({ ...inputs, [key]: value });

  const field = (
    key: keyof typeof v,
    label: string,
    extra: { type?: string; hint?: string; autoComplete?: string; minLength?: number; maxLength?: number; pattern?: string } = {},
  ) => (
    <SiteFormField forId={`site-${key}`} label={label} help={extra.hint} error={fieldErrors[key]}>
      <Input
        id={`site-${key}`}
        type={extra.type ?? "text"}
        autoComplete={extra.autoComplete ?? "off"}
        minLength={extra.minLength}
        maxLength={extra.maxLength}
        pattern={extra.pattern}
        value={v[key]}
        onChange={(e) => setV({ ...v, [key]: e.target.value })}
        required
        aria-invalid={fieldErrors[key] ? true : undefined}
        aria-describedby={fieldErrors[key] || extra.hint ? `site-${key}-note` : undefined}
      />
    </SiteFormField>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          ...v,
          ...(phpChoice ? { phpVersion: effectivePhp } : {}),
          includeWww,
          ...(options.length > 0 ? { parameters: buildParameterValues(options, inputs) } : {}),
        });
      }}
      className="space-y-4"
    >
      {field("name", t.name, { maxLength: SITE_NAME_MAX })}
      {field("domain", t.domain, { hint: t.domainHint })}
      <label className="flex items-center gap-2 text-body text-foreground">
        <input id="site-includeWww" type="checkbox" checked={includeWww} onChange={(e) => setWwwChoice(e.target.checked)} />
        {t.alsoWww.replace("{domain}", domainName.replace(/^www\./, "") || "…")}
      </label>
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
        <div className="flex gap-2">
          <Input
            id="site-adminPassword"
            type={show ? "text" : "password"}
            autoComplete="new-password"
            minLength={12}
            maxLength={128}
            value={v.adminPassword}
            onChange={(e) => setV({ ...v, adminPassword: e.target.value })}
            required
            aria-invalid={fieldErrors.adminPassword ? true : undefined}
            aria-describedby="site-adminPassword-note"
          />
          <Button type="button" variant="outline" size="icon" className="shrink-0" onClick={() => setShow(!show)} aria-label={show ? t.hidePassword : t.showPassword}>
            {show ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </Button>
        </div>
      </SiteFormField>
      {options.length > 0 && (
        <div className="space-y-4">
          <h2 className="text-body font-semibold text-foreground">{t.options}</h2>
          {options.map((p) => {
            const id = `site-param-${p.key}`;
            const shown = shownSiteParameterValue(p, inputs);
            const error = fieldErrors[`param:${p.key}`];
            const describedBy = error ? `${id}-note` : undefined;
            return (
              <SiteFormField key={p.key} forId={id} label={p.type === "boolean" ? undefined : p.label} error={error}>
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
                    aria-invalid={error ? true : undefined}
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
                onChange={(e) => setPhp(e.target.value)}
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
      {extraFields}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={submitting}>
          {submitting ? t.submitting : t.submit}
        </Button>
      </div>
    </form>
  );
}
