import { APP_BUILT_IN_WORDPRESS_TEMPLATE_ID, APP_STACK_BUSY_STATUSES, appFirstRunInBrowser } from "@hosting-panel/contracts";
import { notFound } from "next/navigation";
import { AppStackActions } from "@/components/app-stacks/app-stack-actions";
import { AppStackBackups } from "@/components/app-stacks/app-stack-backups";
import { AppStackDelete } from "@/components/app-stacks/app-stack-delete";
import { AppStackDomains } from "@/components/app-stacks/app-stack-domains";
import { AppStackLinks } from "@/components/app-stacks/app-stack-links";
import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";
import { AppStackProgress } from "@/components/app-stacks/app-stack-progress";
import { AppStackSecrets } from "@/components/app-stacks/app-stack-secrets";
import { AppStackComponents, AppStackData, AppStackHistory, AppStackResources, AppStackSettings } from "@/components/app-stacks/app-stack-sections";
import { hasLinkedDatabases } from "@/components/app-stacks/app-stack-view";
import { StackStatusBadge } from "@/components/app-stacks/app-stack-status";
import { AppStackTasks } from "@/components/app-stacks/app-stack-tasks";
import { AppsUnavailable, appsGate } from "@/components/app-stacks/apps-unavailable";
import { LoadError } from "@/components/shared/load-error";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import {
  fetchServerOrgAppStack,
  fetchServerOrgAppStackBackups,
  fetchServerOrgAppStackBackupSchedule,
  fetchServerOrgAppStackDeployments,
  fetchServerOrgAppStackDomains,
  fetchServerOrgAppStackLinks,
  fetchServerOrgAppStackTasks,
} from "@/lib/server-api";
import { getCustomerContext } from "@/app/(customer)/sites/data";

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={`app-section-${id}`} className="space-y-3">
      <h2 id={`app-section-${id}`} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

export default async function AppStackPage({ params }: { params: Promise<{ stackId: string }> }) {
  const ctx = await getCustomerContext();
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  if (ctx.loadError) return <LoadError m={m} />;
  const gate = appsGate(ctx);
  if (gate) return <AppsUnavailable m={m} reason={gate} />;
  if (!ctx.orgId) return <LoadError m={m} />;
  const orgId = ctx.orgId;
  const { stackId } = await params;
  const r = await fetchServerOrgAppStack(orgId, stackId);
  if (!r.ok) {
    if (r.outcome === "notFound") notFound();
    return r.code === "NOT_SUPPORTED" ? <AppsUnavailable m={m} reason="off" /> : <LoadError m={m} />;
  }
  const s = r.data;
  const [deployments, domains, backups, backupSchedule, links, tasks] = await Promise.all([
    fetchServerOrgAppStackDeployments(orgId, stackId),
    fetchServerOrgAppStackDomains(orgId, stackId),
    fetchServerOrgAppStackBackups(orgId, stackId),
    fetchServerOrgAppStackBackupSchedule(orgId, stackId),
    fetchServerOrgAppStackLinks(orgId, stackId),
    fetchServerOrgAppStackTasks(orgId, stackId),
  ]);
  const d = m.apps.detail;
  const csrfToken = ctx.session.csrfToken;
  const ids = { orgId, stackId, csrfToken };
  // The version that runs: after a change that failed once its components were being created, not the one asked for.
  const shown = s.installed ?? { templateVersionNumber: s.templateVersionNumber, revisionNumber: s.revisionNumber };
  // `unknown` only because the components could not be read lately: the stored status is another (issue #106).
  const stale = s.status === "unknown" && !s.outcomeUnknown;
  // A change is going on: the status says so, or an operation of it is in doubt (it parks the status in `unknown`).
  const changing = s.outcomeUnknown || (APP_STACK_BUSY_STATUSES as readonly string[]).includes(s.status);
  // An operation of the application itself is still open (the customer's own, never the platform's): the one rule for
  // the progress panel and for the text of an unconfirmed outcome. `changing` asks another thing: whether a version is moving.
  const openOperation = s.activeOperationId;
  // The API refuses every change of a private value, a connection or an address while the application is being removed or
  // its removal failed (the only thing left is to remove it again), so the page does not offer one (#381). What exists stays readable.
  const canChange = s.can.update && s.status !== "deleting" && s.status !== "delete_failed";

  return (
    <div className="space-y-8">
      <section aria-labelledby="app-title" className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 id="app-title" className="text-2xl font-bold tracking-tight">
            {s.name}
          </h1>
          <StackStatusBadge status={s.status} stale={stale} m={m} />
        </div>
        <p className="text-sm text-muted-foreground">{format(d.versionLine, { name: s.templateName, n: shown.templateVersionNumber })}</p>
        {shown.revisionNumber !== null && <p className="text-sm text-muted-foreground">{format(d.releaseLine, { n: shown.revisionNumber })}</p>}
        {/* Hidden while a change runs (a busy status, or `unknown` with its outcome in doubt), not while a task, a backup or a
            restore holds an operation: those change no version (issue #205). */}
        {s.installed && !changing && s.revisionNumber !== null && (
          <p className="text-sm">{format(d.notInstalledLine, { version: s.templateVersionNumber, release: s.revisionNumber })}</p>
        )}
        {/* «To be verified» is an operation in doubt only when the stored status says so; otherwise a reading went stale. */}
        {s.outcomeUnknown ? (
          <Alert variant="warning" role="status">
            <AlertTitle>{m.apps.status.unknown}</AlertTitle>
            {/* While an operation is open the panel still checks; once none is, it gave up and the customer is told what to do. */}
            <AlertDescription>{openOperation !== null ? d.unknownBody : d.unconfirmedBody}</AlertDescription>
          </Alert>
        ) : (
          stale && (
            <Alert variant="warning" role="status">
              <AlertDescription>{d.staleBody}</AlertDescription>
            </Alert>
          )
        )}
        {/* What the application does not do, told once for an application made from the built-in WordPress template (#176). */}
        {s.templateId === APP_BUILT_IN_WORDPRESS_TEMPLATE_ID && (
          <Alert role="status">
            <AlertDescription>{d.wordpressMail}</AlertDescription>
          </Alert>
        )}
        {s.status === "draft" && (
          <Alert role="status">
            <AlertDescription>{d.draftBody}</AlertDescription>
          </Alert>
        )}
        {/* Work of the platform holds the application: a refused action has this to point at. */}
        {s.platformWork !== null && (
          <Alert role="status">
            <AlertDescription>{d.platformWork[s.platformWork]}</AlertDescription>
          </Alert>
        )}
        {/* Containers built by an earlier release of the panel: they keep those settings until the next deploy (issue #172).
            Said only while nothing changes: a running change replaces them, and its end reads the containers again.
            Not said after a failed delete either: the only action left is to delete again, so there is nothing to reinstall. */}
        {s.olderSettings && !changing && s.status !== "delete_failed" && (
          <Alert role="status">
            <AlertDescription>{d.olderSettings}</AlertDescription>
          </Alert>
        )}
        <AppStackActions {...ids} status={s.status} actions={s.allowedActions} upgrade={s.upgrade} rollback={s.rollback} />
      </section>
      {openOperation !== null && <AppStackProgress orgId={orgId} operationId={openOperation} />}
      <Section id="components" title={d.section.components}>
        <AppStackComponents components={s.components} m={m} locale={locale} />
      </Section>
      <Section id="logs" title={d.section.logs}>
        <AppStackLogs orgId={orgId} stackId={stackId} componentKeys={s.components.map((c) => c.key)} />
      </Section>
      {tasks !== null && tasks.tasks.length > 0 && (
        <Section id="tasks" title={d.section.tasks}>
          <AppStackTasks {...ids} initial={tasks.tasks} run={tasks.run} canControl={s.can.control} />
        </Section>
      )}
      <Section id="settings" title={d.section.settings}>
        <AppStackSettings parameters={s.parameters} m={m} />
        {/* A draft was never installed: its first install uses the value, so the note that a database keeps its password
            would be false there. `installed` cannot tell (it is set only after a change that failed halfway). For the same
            reason a draft database is offered a suggested password, and an installed one is not. */}
        <AppStackSecrets
          {...ids}
          secrets={s.secretParameters}
          canUpdate={canChange}
          database={s.isDatabase && s.status !== "draft"}
          suggest={s.isDatabase && s.status === "draft"}
        />
      </Section>
      <Section id="links" title={s.isDatabase ? d.section.connection : d.section.links}>
        <AppStackLinks {...ids} initial={links} canUpdate={canChange} />
      </Section>
      <Section id="domains" title={d.section.domains}>
        <AppStackDomains
          {...ids}
          initial={domains}
          ingress={s.ingress}
          pathTargets={s.pathTargets}
          pending={s.routesPending}
          watchCertificates={s.status === "running" || s.status === "degraded" || stale}
          httpAddresses={s.httpAddresses}
          canUpdate={canChange}
          firstRunInBrowser={appFirstRunInBrowser(s.templateId)}
          readsAddress={s.readsAddress}
          status={s.status}
        />
      </Section>
      <Section id="data" title={d.section.data}>
        <AppStackData volumes={s.volumes} m={m} />
      </Section>
      <Section id="backups" title={d.section.backups}>
        <AppStackBackups
          {...ids}
          stackName={s.name}
          status={s.status}
          stale={stale}
          actions={s.allowedActions}
          busy={s.activeOperationId !== null || s.platformWork !== null}
          backups={backups}
          schedule={backupSchedule}
          database={s.isDatabase}
          linkedDatabases={hasLinkedDatabases(links)}
        />
      </Section>
      <Section id="resources" title={d.section.resources}>
        <AppStackResources cpuMilli={s.cpuMilli} memoryBytes={s.memoryBytes} components={s.components} m={m} locale={locale} />
      </Section>
      <Section id="history" title={d.section.history}>
        <AppStackHistory deployments={deployments} m={m} locale={locale} />
      </Section>
      <Section id="danger" title={d.section.danger}>
        <AppStackDelete {...ids} stackName={s.name} hasData={s.volumes.length > 0} status={s.status} actions={s.allowedActions} />
      </Section>
    </div>
  );
}
