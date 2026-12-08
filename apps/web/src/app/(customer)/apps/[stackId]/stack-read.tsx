import { cache } from "react";
import { notFound } from "next/navigation";
import { APP_STACK_BUSY_STATUSES, type AppStackDetailDto } from "@hosting-panel/contracts";
import { AppsUnavailable, appsGate } from "@/components/app-stacks/apps-unavailable";
import { PageLoadError } from "@/components/shared/page-notice";
import { getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerOrgAppStack } from "@/lib/server-api";
import { getCustomerContext } from "@/app/(customer)/sites/data";

/** One read of an application per request: the layout and the page both ask, and the API is called once. */
const readStack = cache((orgId: string, stackId: string) => fetchServerOrgAppStack(orgId, stackId));

/**
 * What every page of an application needs: the application, the customer and the words. When it cannot be had, `fail` is what
 * the page shows instead (a load error, or the notice that applications are off); an application that does not exist is
 * "not found". The customer's layout shows the load error of /v1/me by itself, as the site layout does.
 */
export async function loadStack(stackId: string) {
  const ctx = await getCustomerContext();
  const locale = await getRequestLocale();
  const m: Messages = getMessages(locale);
  // One header for the layout's failures, as the apps list has it: a failed read and a feature that is off share one `h1`.
  const title = ctx.support || ctx.session.user.isServerAdmin ? m.apps.nav : m.apps.list.title;
  const fail = (node: React.ReactNode) => ({ ok: false as const, fail: node });
  if (ctx.loadError) return fail(<PageLoadError title={title} m={m} />);
  const gate = appsGate(ctx);
  if (gate) return fail(<AppsUnavailable m={m} reason={gate} title={title} />);
  if (!ctx.orgId) return fail(<PageLoadError title={title} m={m} />);
  const orgId = ctx.orgId;
  const r = await readStack(orgId, stackId);
  if (!r.ok) {
    if (r.outcome === "notFound") notFound();
    return fail(r.code === "NOT_SUPPORTED" ? <AppsUnavailable m={m} reason="off" title={title} /> : <PageLoadError title={title} m={m} />);
  }
  const s: AppStackDetailDto = r.data;
  const ids = { orgId, stackId, csrfToken: ctx.session.csrfToken };
  // `unknown` only because the components could not be read lately: the stored status is another (issue #106).
  const stale = s.status === "unknown" && !s.outcomeUnknown;
  // A change is going on: the status says so, or an operation of it is in doubt (it parks the status in `unknown`).
  const changing = s.outcomeUnknown || (APP_STACK_BUSY_STATUSES as readonly string[]).includes(s.status);
  // The API refuses every change of a private value, a connection or an address while the application is being removed or
  // its removal failed (the only thing left is to remove it again), so the page does not offer one (#381). What exists stays readable.
  const canChange = s.can.update && s.status !== "deleting" && s.status !== "delete_failed";
  return { ok: true as const, s, m, locale, orgId, stackId, ids, stale, changing, canChange };
}

/** A section of a page of an application: its heading and what it holds. */
export function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={`app-section-${id}`} className="space-y-3">
      <h2 id={`app-section-${id}`} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}
