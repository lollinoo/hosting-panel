"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DOMAIN_HELD_REASON, SITE_LIMIT_REACHED_REASON, SITE_NAME_MAX, SITE_TITLE_MAX, type CustomerSiteTypeDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { SITE_FORM_FIELDS, adminUserRule, type SiteFormBody } from "@/components/customer/site-form";
import { SiteWizard, type SiteWizardSubmitResult } from "@/components/customer/site-wizard";
import { SiteTypeChooser } from "@/components/customer/site-type-chooser";
import { errorMessage, format, type Messages } from "@/i18n";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { randomUuid } from "@/lib/random-uuid";
import { renewKeyAfter } from "@/lib/site-setup";
import { useMessages } from "@/i18n/provider";

export type SiteLimit = { used: number; max: number };

/** At the limit, or past it after the limit was lowered. */
export const isLimitFull = (limit: SiteLimit | null): boolean => limit !== null && limit.used >= limit.max;

/** What a refused field says: the rule the server holds it to when the form states one, else the general sentence. */
function fieldSentence(m: Messages, key: string): string {
  const t = m.site.create;
  if (key === "adminUser") return adminUserRule(t.adminUserHint);
  if (key === "name") return format(t.nameInvalid, { max: SITE_NAME_MAX });
  if (key === "title") return format(t.titleInvalid, { max: SITE_TITLE_MAX });
  return t.fieldInvalid;
}

/**
 * What a refused creation shows: the field errors, the one sentence, and whether to reload the page's data.
 * `siteTypeSent`: the request named a site type, so "not found" means that type is gone.
 * `optionKeys`: the options the form shows, each with a note of its own; a refusal naming anything else is not left silent.
 */
export function createErrorView(
  m: Messages,
  code: string,
  details: { field?: string; reason?: string }[],
  siteTypeSent = false,
  optionKeys: readonly string[] = [],
): { error: string | null; fieldErrors: Record<string, string>; refresh: boolean } {
  const view = { error: null, fieldErrors: {}, refresh: false };
  // First of all: a page kept open across a new sign-in only needs a reload, whatever else the refusal says.
  if (refusalCode(code, details[0]?.reason) === CSRF_STALE_CODE) return { ...view, error: errorMessage(m, CSRF_STALE_CODE) };
  if (code === "DOMAIN_CONFLICT") {
    const held = details.some((d) => d.reason === DOMAIN_HELD_REASON);
    return { ...view, fieldErrors: { domain: held ? m.site.create.domainHeld : m.site.create.domainConflict } };
  }
  // Someone else may have used the last place: reloading shows the usage and the full state.
  if (code === "QUOTA_EXCEEDED" && details[0]?.reason === SITE_LIMIT_REACHED_REASON) {
    return { ...view, error: m.site.create.limitReachedSubmit, refresh: true };
  }
  // The list changed under the customer: reloading shows what is offered now.
  // Placement target NOT_FOUND (hostId / nodePoolId) must not be misclassified as a missing site type.
  const first = details[0];
  const reason = first?.reason;
  const placementNotFound =
    first?.field === "hostId" ||
    first?.field === "nodePoolId" ||
    reason === "host_not_found" ||
    reason === "node_pool_not_found";
  if (code === "NOT_FOUND" && !placementNotFound && (siteTypeSent || reason === "template_unavailable")) {
    return { ...view, error: m.site.create.siteTypeUnavailable, refresh: true };
  }
  if (code === "NODE_TUNNEL_OFFLINE") {
    return { ...view, error: m.errors.NODE_TUNNEL_OFFLINE };
  }
  // An archived or no longer valid site type stays so: "retry" would mislead, the refreshed list shows what is offered now.
  if (code === "RESOURCE_LOCKED" && (reason === "template_archived" || reason === "template_invalid")) {
    return { ...view, error: m.site.create.siteTypeUnavailable, refresh: true };
  }
  // An option, or the PHP choice, that the form still shows but the type's current version dropped or kept for administrators: the type is
  // still offered and no retry of this form can pass, the refreshed page shows the real one.
  const optionGone = (d: { field?: string; reason?: string }) =>
    d.field?.startsWith("parameters.")
      ? d.reason === "unknown" || d.reason === "not_customer"
      : d.field === "phpVersion" && (d.reason === "not_customer" || d.reason === "not_applicable");
  if (code === "VALIDATION_ERROR" && details.some(optionGone)) return { ...view, error: m.site.create.optionsChanged, refresh: true };
  // Without a control to point at, the general sentence must not send the customer to highlighted fields (it names the form's fields instead).
  const general = code === "VALIDATION_ERROR" ? m.site.create.invalid : errorMessage(m, code);
  if (code === "VALIDATION_ERROR" && details.some((d) => d.field)) {
    const fieldErrors: Record<string, string> = {};
    // An option is reported as parameters.<key> and sits under its own control; any other field by its last part.
    for (const d of details) {
      if (!d.field) continue;
      const key = d.field.startsWith("parameters.") ? `param:${d.field.slice("parameters.".length)}` : d.field.split(".").pop()!;
      fieldErrors[key] = fieldSentence(m, key);
    }
    // A field with no control (an option reported by its array index, or by a key the form does not show) must not fail silently.
    const shown = new Set([...SITE_FORM_FIELDS, ...optionKeys.map((key) => `param:${key}`)]);
    return { ...view, error: Object.keys(fieldErrors).every((key) => shown.has(key)) ? null : general, fieldErrors };
  }
  return { ...view, error: general };
}

export function NewSite({
  orgId,
  csrfToken,
  siteTypes,
  limit,
  noSiteTypes = false,
  initialTypeId,
  backHref = "/apps/new",
}: {
  orgId: string;
  csrfToken: string;
  siteTypes: readonly CustomerSiteTypeDto[];
  limit: SiteLimit | null;
  /** The list was read and is empty (not: could not be read), so there is nothing to create. */
  noSiteTypes?: boolean;
  /** The type the chooser picked; one not offered falls back to the first, as a reloaded list does. */
  initialTypeId?: string | null;
  /** Where Back from the Configure step returns to. */
  backHref?: string;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const router = useRouter();
  // One key per page instance: a double click or a retry after a lost reply cannot create two sites.
  const idempotencyKey = useRef(randomUuid());
  const [typeId, setTypeId] = useState<string | null>(initialTypeId ?? siteTypes[0]?.id ?? null);
  // A choice that is no longer offered (the list was reloaded) falls back to the first one, as the chooser shows.
  const selected = siteTypes.find((type) => type.id === typeId) ?? siteTypes[0] ?? null;

  async function submit(form: SiteFormBody): Promise<SiteWizardSubmitResult> {
    const body = selected ? { ...form, templateId: selected.id } : form;
    try {
      const res = await fetch(`${visitPath}/api/bff/orgs/${orgId}/managed-sites`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, "Idempotency-Key": idempotencyKey.current },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 202 && data?.data?.siteId) {
        router.push(`${visitPath}/sites/${data.data.siteId}`);
        return { ok: true };
      }
      const code = typeof data?.error?.code === "string" ? data.error.code : "";
      const view = createErrorView(m, code, data?.error?.details ?? [], selected !== null, selected?.parameters.map((p) => p.key));
      if (view.refresh) router.refresh();
      // A 4xx is not stored under its key and a fixed form is a new request; after a 5xx the same key must replay.
      // NODE_TUNNEL_OFFLINE is returned before dispatch, so rotating the key and surfacing the error is safe.
      const known = renewKeyAfter(res.status) || code === "NODE_TUNNEL_OFFLINE";
      if (known) idempotencyKey.current = randomUuid();
      return {
        ok: false,
        error: known ? view.error : m.apps.wizard.createUnknown,
        fieldErrors: known ? view.fieldErrors : {},
        unknown: !known,
      };
    } catch {
      return { ok: false, error: m.apps.wizard.createUnknown, fieldErrors: {}, unknown: true };
    }
  }

  // The limit comes first: it is the cause the customer can act on, and the list may be empty for the same reason.
  const blocked = limit && isLimitFull(limit) ? format(m.site.create.limitReached, { max: limit.max }) : noSiteTypes ? m.site.create.noSiteTypes : null;

  return (
    <div className="space-y-6">
      <PageHeader title={m.site.create.title} subtitle={m.site.create.intro} />
      <div className="max-w-3xl space-y-6">
        {limit && (
          <p className="text-body text-muted" data-site-usage>
            {format(m.site.create.usage, limit)}
          </p>
        )}
        {blocked ? (
          <Alert variant="warning" role="status">
            <AlertDescription>{blocked}</AlertDescription>
          </Alert>
        ) : (
          <SiteWizard
            onSubmit={submit}
            siteType={selected}
            backHref={backHref}
            siteTypeChooser={siteTypes.length > 1 ? <SiteTypeChooser siteTypes={siteTypes} value={selected?.id ?? null} onChange={setTypeId} /> : undefined}
          />
        )}
      </div>
    </div>
  );
}
