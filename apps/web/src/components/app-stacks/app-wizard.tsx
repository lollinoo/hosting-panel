"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "@/components/customer/visit-path";
import { useRouter } from "next/navigation";
import {
  appFirstRunInBrowser,
  APP_DATABASE_TEMPLATE_CATEGORY,
  APP_STACK_PROCESS_MARK_PATTERN,
  APP_STACK_SECRET_MIN_LENGTH,
  APP_TEMPLATE_LIMITS,
  AppStackDomainEntrySchema,
  MAX_APP_STACK_DOMAINS,
  SetAppStackSecretInputSchema,
  type AdminCreateAppStackInput,
  type AppTemplateParameter,
  type AppTemplateParameterEntry,
  type CreateAppStackInput,
  type CustomerAppTemplateDto,
  type HostDto,
  type NodePoolDto,
} from "@hosting-panel/contracts";
import {
  SitePlacementSelect,
  formatSitePlacementSummary,
  isSitePlacementError,
  parseSitePlacementValue,
  shouldShowSitePlacement,
} from "@/components/admin/site-placement-select";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { PageHeader } from "@/components/ui/page-header";
import { format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatAdminErrorText, resolveAdminApiError } from "@/lib/admin-api-error";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { randomUuid } from "@/lib/random-uuid";
import { renewKeyAfter } from "@/lib/site-setup";
import { appStackRefusalText, appStackSecretRefusalText, appStackSettingRefusalText, formatCpu, formatMemory } from "./app-stack-view";
import { RoutePasswordSuggest } from "./route-password-suggest";
import { WIZARD_STEPS, WizardSteps, type WizardStep } from "./wizard-steps";

export type ParameterInputs = Record<string, string | boolean>;

/** Non-secret customer parameters only; blank text → omitted (default applies); integer text → Number when /^-?\d{1,10}$/, else the text (the API refuses it with a located error); boolean → boolean; others → string. Source order. */
export function buildAppParameterEntries(parameters: readonly AppTemplateParameter[], inputs: ParameterInputs): AppTemplateParameterEntry[] {
  return parameters.flatMap((p): AppTemplateParameterEntry[] => {
    if (!p.customer || p.type === "secret" || !Object.hasOwn(inputs, p.key)) return [];
    const v = inputs[p.key]!;
    if (typeof v === "boolean") return [{ key: p.key, value: v }];
    if (v.trim() === "") return [];
    return [{ key: p.key, value: p.type === "integer" && /^-?\d{1,10}$/.test(v) ? Number(v) : v }];
  });
}

/** Keys of required secret parameters not typed yet. */
export function missingSecretKeys(parameters: readonly AppTemplateParameter[], typed: ReadonlySet<string>): string[] {
  return parameters.filter((p) => p.type === "secret" && p.required && !typed.has(p.key)).map((p) => p.key);
}

export interface DomainRow {
  hostname: string;
  target: number;
}

/** The addresses of a new application start with compression on (ADR-0037 R4); «Opzioni» turns it off afterwards. */
export function buildDomainEntries(
  rows: readonly DomainRow[],
  ingress: CustomerAppTemplateDto["ingress"],
): { hostname: string; componentKey: string; port: number; compression: true }[] {
  return rows.flatMap((r) => {
    const hostname = r.hostname.trim().toLowerCase();
    const to = ingress[r.target];
    return hostname && to ? [{ hostname, componentKey: to.componentKey, port: to.port, compression: true as const }] : [];
  });
}

const fieldOf = (field: string | undefined): [string, WizardStep] | null => {
  if (field === "ownerOrganizationId") return ["ownerOrganizationId", "configure"];
  if (field === "name") return ["name", "configure"];
  if (field?.startsWith("parameters.")) return [`param:${field.slice("parameters.".length)}`, "configure"];
  const domain = field?.match(/^domains\.(\d+)\.hostname$/);
  return domain ? [`domain:${domain[1]}`, "domains"] : null;
};
/** Refusals about an address that may name no row: they belong to the addresses step. */
const ADDRESS_CODES = new Set(["DOMAIN_CONFLICT", "CERTIFICATE_IN_USE"]);

/** Error envelope → {error, fieldErrors, step}: the first located field decides the step. */
export function wizardErrorView(
  m: Messages,
  code: string,
  details: readonly { field?: string; reason?: string; message?: string }[],
): { error: string; fieldErrors: Record<string, string>; step: WizardStep | null } {
  const fieldErrors: Record<string, string> = {};
  let step: WizardStep | null = null;
  for (const d of details) {
    const at = fieldOf(d.field);
    if (!at) continue;
    fieldErrors[at[0]] = appStackSettingRefusalText(m, code, d);
    step ??= at[1];
  }
  if (step === null && ADDRESS_CODES.has(code)) step = "domains";
  return { error: appStackRefusalText(m, code, details[0]?.reason), fieldErrors, step };
}

type Envelope = { data?: { stackId?: unknown }; error?: { code?: string; message?: string; details?: { field?: string; reason?: string; limit?: string; message?: string }[] } } | null;

/** keyedSend, but a refusal keeps every detail so the form can point at each field. `known` is false when the key is kept: whether the request took effect is unknown. `settles` names the refusals that end the request for good. */
async function post(
  keys: Record<string, string>,
  csrfToken: string,
  name: string,
  url: string,
  body: unknown,
  settles: (status: number, data: Envelope) => boolean = renewKeyAfter,
): Promise<{ ok: boolean; known: boolean; status: number; data: Envelope }> {
  const key = (keys[name] ??= randomUuid());
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as Envelope;
    // A success whose body is lost names nothing the page can go on with: the key stays so a retry replays it.
    const known = (res.ok && data !== null) || settles(res.status, data);
    if (known) delete keys[name];
    // The guard's refusal of a token left over from an earlier sign-in reads as its own code, as in keyedSend.
    if (refusalCode(data?.error?.code, data?.error?.details?.[0]?.reason) === CSRF_STALE_CODE) data!.error!.code = CSRF_STALE_CODE;
    return { ok: res.ok, known, status: res.status, data };
  } catch {
    return { ok: false, known: false, status: 0, data: null };
  }
}

/** A retried create is settled only by a refusal of its content; a session, access or rate answer says nothing of the attempt before it. */
const refusesCreate = (status: number, data: Envelope) =>
  // Only an application that holds the key answers a create this way: the first attempt may well have made it.
  (status === 400 || status === 409 || status === 422) && data?.error?.code !== "IDEMPOTENCY_CONFLICT";
/** Codes whose own sentence would say more than anyone knows here: «not found» reads as «no application», «key already used» as «reload and try again». */
const UNKNOWN_CODES = new Set(["NOT_FOUND", "IDEMPOTENCY_CONFLICT"]);

const noteClass = (error: string | undefined) => (error ? "mt-1.5 text-caption text-down" : "mt-1.5 text-caption text-muted");

const Add = ACTION_ICON.add;
const Remove = ACTION_ICON.delete;

export type AppWizardCustomerOption = { organizationId: string; name: string; ownerEmail: string };

export function AppWizard({
  orgId,
  csrfToken,
  entry,
  apiBase,
  backHref = "/apps/new",
  appsHref = "/apps",
  detailBase = "/apps",
  customers,
  hosts,
  nodePools,
}: {
  orgId?: string;
  csrfToken: string;
  entry: CustomerAppTemplateDto;
  /** Defaults to `${visitPath}/api/bff/orgs/${orgId}/app-stacks`. Administrators pass `/api/admin/app-stacks`. */
  apiBase?: string;
  backHref?: string;
  appsHref?: string;
  detailBase?: string;
  /** When provided (administrator flow), renders a required customer picker and sends `ownerOrganizationId`. */
  customers?: readonly AppWizardCustomerOption[];
  /** Optional multi-node worker hosts for administrator placement selection. */
  hosts?: readonly HostDto[];
  /** Optional active node pools for administrator placement selection. */
  nodePools?: readonly NodePoolDto[];
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>("configure");
  const [name, setName] = useState("");
  const [inputs, setInputs] = useState<ParameterInputs>({});
  const [typedSecrets, setTypedSecrets] = useState<string[]>([]);
  const [domains, setDomains] = useState<DomainRow[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [createdStackId, setCreatedStackId] = useState<string | null>(null);
  const [saved, setSaved] = useState<string[]>([]);
  // A create sent whose outcome is unknown: Retry sends this very body under the same key, so it replays instead of creating a second application.
  const [unsure, setUnsure] = useState<CreateAppStackInput | AdminCreateAppStackInput | null>(null);
  const [ownerOrgId, setOwnerOrgId] = useState(customers && customers.length === 1 ? customers[0]!.organizationId : "");
  const [placement, setPlacement] = useState("");
  const [placementError, setPlacementError] = useState<string | null>(null);
  const secretValues = useRef(new Map<string, string>());
  const keys = useRef<Record<string, string>>({});
  // Typed again after the application exists; an empty field keeps the value typed before.
  const retyped = useRef(new Map<string, string>());
  // The password field of each private value of a built-in database: what «Suggest a password» writes into (#68). Created
  // when the field is first drawn; it holds the field, never the password.
  const fields = useRef(new Map<string, { current: HTMLInputElement | null }>());
  useEffect(() => {
    const values = secretValues.current;
    const again = retyped.current;
    return () => {
      values.clear();
      again.clear();
    };
  }, []);

  const t = m.apps.wizard;
  // Once the application exists what was sent is final: the earlier steps are closed and only the private values left are open.
  const finishing = createdStackId !== null;
  // Until the create's outcome is known nothing may change: any change would go out under the same key.
  const view: WizardStep = finishing || unsure ? "install" : step;
  const params = entry.parameters.filter((p) => p.customer);
  const secretKeys = params.filter((p) => p.type === "secret").map((p) => p.key);
  const entries = buildAppParameterEntries(params, inputs);
  // An application that opens its setup in the browser takes no address at its install: it is added behind a password
  // from the application's page (#51, ADR-0036 §8.11), so the wizard has no addresses step and sends none.
  const afterInstall = appFirstRunInBrowser(entry.id);
  const steps: readonly WizardStep[] = afterInstall ? WIZARD_STEPS.filter((s) => s !== "domains") : WIZARD_STEPS;
  const domainEntries = afterInstall ? [] : buildDomainEntries(domains, entry.ingress);
  const detailHref = (id: string) => `${detailBase}/${encodeURIComponent(id)}`;
  const selectedCustomer = customers?.find((c) => c.organizationId === ownerOrgId) ?? null;
  const showPlacement = Boolean(customers) && shouldShowSitePlacement(hosts ?? []);
  const targetText = (to: { componentKey: string; port: number }) => format(t.target, { component: to.componentKey, port: to.port });

  const setInput = (key: string, v: string | boolean) => setInputs({ ...inputs, [key]: v });
  const typeSecret = (key: string, v: string) => {
    if (v) secretValues.current.set(key, v);
    else secretValues.current.delete(key);
    setTypedSecrets(secretKeys.filter((k) => (k === key ? v !== "" : typedSecrets.includes(k))));
  };
  const retypeSecret = (key: string, v: string) => {
    if (v) retyped.current.set(key, v);
    else retyped.current.delete(key);
  };
  const setRow = (i: number, row: DomainRow) => setDomains(domains.map((r, j) => (j === i ? row : r)));

  const next = () => {
    const errors: Record<string, string> = {};
    if (step === "configure") {
      if (customers && !ownerOrgId) errors.ownerOrganizationId = t.required;
      if (!name.trim()) errors.name = t.required;
      for (const k of missingSecretKeys(params, new Set(typedSecrets))) errors[`param:${k}`] = t.required;
      // The server refuses a platform mark with no reason a page can show: say it here (ADR-0041); and a value shorter than
      // the log reader masks, as the server would (BUG-43).
      for (const k of typedSecrets) {
        const v = secretValues.current.get(k) ?? "";
        if (v.length > 0 && v.length < APP_STACK_SECRET_MIN_LENGTH) errors[`param:${k}`] = appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short");
        else if (APP_STACK_PROCESS_MARK_PATTERN.test(v)) errors[`param:${k}`] = t.valueReserved;
      }
      for (const [k, v] of Object.entries(inputs)) {
        if (typeof v === "string" && APP_STACK_PROCESS_MARK_PATTERN.test(v)) errors[`param:${k}`] = t.valueReserved;
      }
    }
    if (step === "domains") {
      // The same hostname rules the server applies, so a refusal never lands on a step without the field.
      const seen = new Set<string>();
      domains.forEach((r, i) => {
        const raw = r.hostname.trim().toLowerCase();
        if (!raw) return;
        const parsed = AppStackDomainEntrySchema.shape.hostname.safeParse(raw);
        if (!parsed.success) errors[`domain:${i}`] = t.domainInvalid;
        else if (seen.has(parsed.data)) errors[`domain:${i}`] = t.domainRepeated;
        else seen.add(parsed.data);
      });
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    // Rows and the sent list keep the same indexes, so a refusal on domains.<i> points at row i.
    if (step === "domains") setDomains(domains.filter((r) => r.hostname.trim() !== ""));
    setStep(steps[steps.indexOf(step) + 1]!);
  };

  async function install() {
    setBusy(true);
    setError(null);
    setFieldErrors({});
    setPlacementError(null);
    const base = apiBase ?? `${visitPath}/api/bff/orgs/${orgId}/app-stacks`;
    let id = createdStackId;
    if (id === null) {
      const body: CreateAppStackInput | AdminCreateAppStackInput = unsure ?? {
        ...(customers ? { ownerOrganizationId: ownerOrgId } : {}),
        ...(showPlacement ? parseSitePlacementValue(placement) : {}),
        templateVersionId: entry.versionId,
        name: name.trim(),
        parameters: entries,
        domains: domainEntries,
        deploy: typedSecrets.length === 0,
      };
      const settlesCreate = (status: number, data: Envelope) =>
        (unsure ? refusesCreate(status, data) : renewKeyAfter(status)) || data?.error?.code === "NODE_TUNNEL_OFFLINE";
      const r = await post(keys.current, csrfToken, "create", base, body, settlesCreate);
      const created = r.ok ? r.data?.data?.stackId : undefined;
      if (typeof created !== "string" && !r.known) {
        setUnsure(body);
        const code = r.data?.error?.code;
        // A 4xx here is about the session, the access or the pace, not the create: its own sentence when the panel has one.
        const own = code && !UNKNOWN_CODES.has(code) && renewKeyAfter(r.status) ? appStackRefusalText(m, code, r.data?.error?.details?.[0]?.reason) : null;
        // A stale token says to reload, which drops the kept key: «trying again from this page is safe» no longer holds, the list is where to look.
        const shown = code === CSRF_STALE_CODE && own ? t.createStaleUnknown : own;
        // Signed out, every Retry here is refused: the list, after signing in again, is where to look.
        setError(r.status === 401 ? t.createSignedOut : shown && shown !== m.errors.generic ? shown : t.createUnknown);
        setBusy(false);
        return;
      }
      setUnsure(null);
      if (typeof created !== "string") {
        const errCode = r.data?.error?.code ?? "";
        const errDetails = r.data?.error?.details ?? [];
        const view = wizardErrorView(m, errCode, errDetails);
        if (customers && isSitePlacementError(errCode, errDetails)) {
          const resolved = resolveAdminApiError(m, r.data);
          const errorText = formatAdminErrorText(resolved);
          const fieldText = resolved.fieldErrors.hostId ?? resolved.fieldErrors.nodePoolId ?? errorText;
          if (errDetails.some((d) => d.reason === "host_not_found" || d.reason === "node_pool_not_found")) {
            router.refresh();
          }
          setError(errorText);
          setFieldErrors(view.fieldErrors);
          setPlacementError(fieldText);
          setStep("configure");
          setBusy(false);
          return;
        }
        setError(view.error);
        setFieldErrors(view.fieldErrors);
        if (view.step) setStep(view.step);
        setBusy(false);
        return;
      }
      id = created;
      setCreatedStackId(id);
      if (body.deploy) return router.push(visitPath + detailHref(id));
    }
    // A value typed again gets the checks Next gave the first one: a platform mark, and a value too short to mask.
    const refused = typedSecrets.flatMap((k): [string, string][] => {
      const v = retyped.current.get(k);
      if (v === undefined) return [];
      if (v.length < APP_STACK_SECRET_MIN_LENGTH) return [[`param:${k}`, appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short")]];
      return APP_STACK_PROCESS_MARK_PATTERN.test(v) ? [[`param:${k}`, t.valueReserved]] : [];
    });
    if (refused.length > 0) {
      setFieldErrors(Object.fromEntries(refused));
      setError(t.secretFailed);
      setBusy(false);
      return;
    }
    const at = `${base}/${encodeURIComponent(id)}`;
    let remaining = typedSecrets;
    let done = saved;
    for (const key of typedSecrets) {
      const value = retyped.current.get(key) ?? secretValues.current.get(key);
      const r = await post(keys.current, csrfToken, `secret:${key}`, `${at}/secrets`, { parameterKey: key, value });
      if (!r.ok) {
        // As the secrets panel reads it: a value too long for what the store keeps names no number of characters.
        const first = r.data?.error?.details?.[0];
        setFieldErrors({ [`param:${key}`]: appStackSecretRefusalText(m, { code: r.data?.error?.code ?? "", reason: first?.reason, limit: first?.limit }) });
        setError(t.secretFailed);
        setBusy(false);
        return;
      }
      secretValues.current.delete(key);
      retyped.current.delete(key);
      remaining = remaining.filter((k) => k !== key);
      done = [...done, key];
      setTypedSecrets(remaining);
      setSaved(done);
    }
    const r = await post(keys.current, csrfToken, "deploy", `${at}/deploy`, {});
    if (!r.ok) {
      setError(appStackRefusalText(m, r.data?.error?.code ?? "", r.data?.error?.details?.[0]?.reason, "draft"));
      setBusy(false);
      return;
    }
    secretValues.current.clear();
    retyped.current.clear();
    router.push(visitPath + detailHref(id));
  }

  const parameterField = (p: AppTemplateParameter) => {
    const id = `app-param-${p.key}`;
    const fieldError = fieldErrors[`param:${p.key}`];
    const typed = Object.hasOwn(inputs, p.key) ? inputs[p.key] : undefined;
    const text = typeof typed === "string" ? typed : "";
    const common = { id, "aria-invalid": fieldError ? true : undefined, "aria-describedby": `${id}-note` } as const;
    const label = <Label htmlFor={id}>{p.label}</Label>;
    let control: ReactNode;
    let note: string;
    // The password of a built-in database is one the customer sets, and the panel cannot show it later (#68, ADR-0039): it
    // offers to suggest one, the same way the address forms do, and says to copy it now.
    let suggest: ReactNode = null;
    if (p.type === "secret") {
      const database = entry.category === APP_DATABASE_TEMPLATE_CATEGORY;
      const hint = database ? t.databaseSecretHint : t.secretHint;
      note = typedSecrets.includes(p.key) ? `${hint} ${t.secretKept}` : hint;
      let field: { current: HTMLInputElement | null } | undefined;
      if (database) {
        field = fields.current.get(p.key);
        if (!field) fields.current.set(p.key, (field = { current: null }));
        const own = field;
        suggest = (
          <RoutePasswordSuggest
            id={id}
            fieldRef={own}
            busy={busy}
            suggestedText={t.databaseSecretSuggested}
            fieldLabel={p.label}
            // The field was written to, not typed into: the value goes where a typed one does.
            onSuggest={() => (finishing ? retypeSecret : typeSecret)(p.key, own.current?.value ?? "")}
          />
        );
      }
      control = (
        <Input
          {...common}
          ref={field}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          maxLength={SetAppStackSecretInputSchema.shape.value.maxLength ?? undefined}
          // The loop reads each value at its turn: one typed while an earlier one is sent would go out half-typed.
          disabled={busy}
          onChange={(e) => (finishing ? retypeSecret : typeSecret)(p.key, e.target.value)}
        />
      );
    } else {
      note = format(t.defaultValue, { value: String(p.default) });
      control =
        p.type === "enum" ? (
          <NativeSelect {...common} value={typed === undefined ? p.default : text} onChange={(e) => setInput(p.key, e.target.value)}>
            {p.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </NativeSelect>
        ) : p.type === "boolean" ? (
          <input type="checkbox" {...common} checked={typeof typed === "boolean" ? typed : p.default} onChange={(e) => setInput(p.key, e.target.checked)} />
        ) : p.type === "integer" ? (
          <Input {...common} type="number" step={1} min={p.min} max={p.max} autoComplete="off" value={text} onChange={(e) => setInput(p.key, e.target.value)} />
        ) : (
          <Input {...common} type="text" maxLength={APP_TEMPLATE_LIMITS.stringValue} autoComplete="off" value={text} onChange={(e) => setInput(p.key, e.target.value)} />
        );
    }
    return (
      <div key={p.key} className="space-y-1.5">
        {p.type === "boolean" ? (
          <div className="flex items-center gap-2 text-body text-foreground">
            {control}
            {label}
          </div>
        ) : (
          <>
            {label}
            {control}
            {suggest}
          </>
        )}
        <p id={`${id}-note`} className={noteClass(fieldError)}>
          {fieldError ?? note}
        </p>
      </div>
    );
  };

  const shownValue = (p: AppTemplateParameter) => {
    if (p.type === "secret") {
      if (saved.includes(p.key)) return t.secretSaved;
      if (!typedSecrets.includes(p.key)) return t.secretUnset;
      return finishing ? t.secretPending : t.secretSet;
    }
    const given = entries.find((e) => e.key === p.key);
    return given ? String(given.value) : format(t.defaultValue, { value: String(p.default) });
  };

  const summary = (
    <dl className="grid gap-x-6 gap-y-2 text-body sm:grid-cols-[auto_1fr]">
      {selectedCustomer && (
        <>
          <dt className="font-medium text-foreground">{m.admin.sites.owner}</dt>
          <dd>{format(m.admin.sites.customerOption, { name: selectedCustomer.name, email: selectedCustomer.ownerEmail })}</dd>
        </>
      )}
      {showPlacement && (
        <>
          <dt className="font-medium text-foreground">{m.admin.sites.placementSummaryLabel}</dt>
          <dd>{formatSitePlacementSummary(placement, hosts ?? [], nodePools ?? [], m.admin.sites.placementAuto)}</dd>
        </>
      )}
      <dt className="font-medium text-foreground">{t.name}</dt>
      <dd>{name.trim()}</dd>
      <dt className="font-medium text-foreground">{m.apps.list.col.version}</dt>
      <dd>{format(t.versionLine, { name: entry.name, n: entry.versionNumber })}</dd>
      {params.map((p) => (
        <Fragment key={p.key}>
          <dt className="font-medium text-foreground">{p.label}</dt>
          <dd>{shownValue(p)}</dd>
        </Fragment>
      ))}
      <dt className="font-medium text-foreground">{m.apps.detail.section.domains}</dt>
      <dd>
        {domainEntries.length === 0 ? (
          m.apps.list.noAddress
        ) : (
          <ul>
            {domainEntries.map((d) => (
              <li key={d.hostname}>
                {d.hostname}
                {entry.ingress.length > 1 ? ` · ${targetText(d)}` : ""}
              </li>
            ))}
          </ul>
        )}
      </dd>
      <dt className="font-medium text-foreground">{m.apps.detail.section.resources}</dt>
      <dd>{format(m.apps.resources.total, { cpu: formatCpu(entry.cpuMilli, locale), memory: formatMemory(entry.memoryBytes, locale) })}</dd>
    </dl>
  );

  return (
    <div className="space-y-6">
      <PageHeader title={entry.name} />
      <div className="max-w-3xl space-y-6">
        <WizardSteps current={view} steps={steps} />
        <section aria-labelledby="app-step-title" className="space-y-4">
          <h2 id="app-step-title" className="text-section font-semibold text-foreground">
            {t.step[view]}
          </h2>
          {view === "configure" && (
            <>
              {customers && (
                <div>
                  <Label htmlFor="app-owner" className="mb-1.5 block">
                    {m.admin.sites.owner}
                  </Label>
                  <NativeSelect
                    id="app-owner"
                    value={ownerOrgId}
                    onChange={(e) => setOwnerOrgId(e.target.value)}
                    aria-invalid={fieldErrors.ownerOrganizationId ? true : undefined}
                    aria-describedby={fieldErrors.ownerOrganizationId ? "app-owner-note" : undefined}
                  >
                    {customers.length !== 1 && <option value="">{m.admin.sites.selectCustomerOption}</option>}
                    {customers.map((c) => (
                      <option key={c.organizationId} value={c.organizationId}>
                        {format(m.admin.sites.customerOption, { name: c.name, email: c.ownerEmail })}
                      </option>
                    ))}
                  </NativeSelect>
                  {fieldErrors.ownerOrganizationId && (
                    <p id="app-owner-note" className={noteClass(fieldErrors.ownerOrganizationId)}>
                      {fieldErrors.ownerOrganizationId}
                    </p>
                  )}
                </div>
              )}
              {showPlacement && (
                <SitePlacementSelect
                  id="app-placement"
                  value={placement}
                  onChange={(v) => {
                    setPlacement(v);
                    setPlacementError(null);
                  }}
                  hosts={hosts ?? []}
                  nodePools={nodePools ?? []}
                  disabled={busy}
                  error={placementError}
                />
              )}
              <div>
                <Label htmlFor="app-name" className="mb-1.5 block">
                  {t.name}
                </Label>
                <Input
                  id="app-name"
                  maxLength={64}
                  autoComplete="off"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  aria-describedby="app-name-note"
                />
                <p id="app-name-note" className={noteClass(fieldErrors.name)}>
                  {fieldErrors.name ?? t.nameHint}
                </p>
              </div>
              {params.map(parameterField)}
            </>
          )}
          {view === "domains" &&
            (entry.ingress.length === 0 ? (
              <p className="text-body text-muted">{t.noDomains}</p>
            ) : (
              <>
                <p id="app-domains-note" className="text-body text-muted">
                  {t.domainsHint}
                </p>
                {domains.map((row, i) => {
                  const id = `app-domain-${i}`;
                  const fieldError = fieldErrors[`domain:${i}`];
                  return (
                    <div key={i} className="space-y-3 rounded-lg border bg-surface p-4">
                      <FieldRow columns="1fr auto">
                        <FieldRowField label={format(t.domainLabel, { n: i + 1 })} htmlFor={id} error={fieldError} errorId={`${id}-note`}>
                          <Input
                            id={id}
                            inputMode="url"
                            autoComplete="off"
                            value={row.hostname}
                            onChange={(e) => setRow(i, { ...row, hostname: e.target.value })}
                            aria-invalid={fieldError ? true : undefined}
                            aria-describedby={fieldError ? `app-domains-note ${id}-note` : "app-domains-note"}
                          />
                        </FieldRowField>
                        <FieldRowActions>
                          <Button
                            type="button"
                            variant="outline"
                            aria-label={format(t.removeDomain, { n: i + 1 })}
                            onClick={() => setDomains(domains.filter((_, j) => j !== i))}
                          >
                            <Remove aria-hidden="true" />
                            {m.apps.domains.remove}
                          </Button>
                        </FieldRowActions>
                      </FieldRow>
                      {entry.ingress.length > 1 && (
                        <div>
                          <Label htmlFor={`${id}-target`} className="mb-1.5 block">
                            {t.targetLabel}
                          </Label>
                          <NativeSelect id={`${id}-target`} value={row.target} onChange={(e) => setRow(i, { ...row, target: Number(e.target.value) })}>
                            {entry.ingress.map((to, j) => (
                              <option key={j} value={j}>
                                {targetText(to)}
                              </option>
                            ))}
                          </NativeSelect>
                        </div>
                      )}
                    </div>
                  );
                })}
                {domains.length < MAX_APP_STACK_DOMAINS && (
                  <Button type="button" variant="outline" onClick={() => setDomains([...domains, { hostname: "", target: 0 }])}>
                    <Add aria-hidden="true" />
                    {t.addDomain}
                  </Button>
                )}
              </>
            ))}
          {view === "review" && (
            <>
              {summary}
              {afterInstall && <p className="text-body text-muted">{t.addressAfterInstall}</p>}
              <p className="text-body text-muted">{t.dataNote}</p>
              <p className="text-body text-muted">{t.backupNote}</p>
            </>
          )}
          {unsure && summary}
          {finishing && (
            <>
              <p className="text-body text-foreground">{t.created}</p>
              {summary}
              {params.filter((p) => typedSecrets.includes(p.key)).map(parameterField)}
            </>
          )}
        </section>
        <p aria-live="polite" className="text-body text-muted">
          {busy ? t.installing : null}
        </p>
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
            <p>{error}</p>
          </AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          {finishing ? (
            <Button asChild variant="outline">
              <Link href={detailHref(createdStackId)}>
                <ACTION_ICON.open aria-hidden />
                {t.openApp}
              </Link>
            </Button>
          ) : unsure ? (
            // The key lives in this page only: the list is where to look before installing again from elsewhere.
            <Button asChild variant="outline">
              <Link href={appsHref}>
                <ACTION_ICON.open aria-hidden />
                {customers ? m.admin.sites.title : t.appsLink}
              </Link>
            </Button>
          ) : view === "configure" ? (
            <Button asChild variant="outline">
              <Link href={backHref}>{t.back}</Link>
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={busy} onClick={() => setStep(steps[steps.indexOf(step) - 1]!)}>
              {t.back}
            </Button>
          )}
          {view === "review" ? (
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("install");
                return install();
              }}
            >
              {t.install}
            </Button>
          ) : view === "install" ? (
            error && (
              <Button type="button" disabled={busy} onClick={install}>
                {t.retry}
              </Button>
            )
          ) : (
            <Button type="button" onClick={next}>
              {t.next}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
