import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import {
  fetchServerAdminAppStack,
  fetchServerAdminAppStackBackups,
  fetchServerAdminAppStackBackupTargets,
  fetchServerAdminBackupTargets,
} from "@/lib/server-api";
import { Tag } from "@/components/ui/badge";
import { APP_STACK_STATUS_TONE } from "@/components/app-stacks/app-stack-view";
import { Facts } from "@/components/ui/facts";
import { FOCUS_RING } from "@/components/ui/focus";
import { PageHeader } from "@/components/ui/page-header";
import { ErrorState } from "@/components/ui/states";
import { Panel } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { pageTitle } from "@/lib/page-title";
import { cn } from "@/lib/utils";
import { AppStackBackupDestinations } from "@/components/admin/app-stack-backup-destinations";
import { AppStackUnavailable } from "@/components/admin/app-stack-unavailable";
import { AdminAppStackBackups } from "@/components/app-stacks/admin-app-stack-backups";
import { AdminAppStackComponents } from "@/components/app-stacks/admin-app-stack-components";
import { AdminAppStackFiles } from "@/components/admin/app-stack-files";
import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.appStack.title);

/** One customer's application for the server administrator (ADR-0041): whose it is, its components, their logs, a terminal in each, the files of its volumes while it is stopped (ADR-0045) and its backups to download (#61). */
export default async function AdminAppStackPage({
  params,
  searchParams,
}: {
  params: Promise<{ stackId: string }>;
  searchParams: Promise<{ download?: string | string[] }>;
}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { stackId } = await params;
  const { download } = await searchParams;
  const [m, r] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminAppStack(stackId)]);
  if (!r.ok) {
    if (r.outcome === "notFound") notFound();
    return <AppStackUnavailable m={m} code={r.code} />;
  }
  // Only for an application that exists and is on this server: a missing or unavailable one asks for nothing more, and
  // a failed read leaves only its own section out.
  const [backups, choice, targets] = await Promise.all([
    fetchServerAdminAppStackBackups(stackId),
    fetchServerAdminAppStackBackupTargets(stackId),
    fetchServerAdminBackupTargets(),
  ]);
  const t = m.admin.appStack;
  const stack = r.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title={stack.name}
        status={
          <>
            <StatusPill tone={APP_STACK_STATUS_TONE[stack.status]}>{m.admin.appTemplates.stackStatus[stack.status]}</StatusPill>
            <Tag>{t.kind}</Tag>
          </>
        }
        subtitle={stack.olderSettings ? t.olderSettings : undefined}
      />
      <Panel title={t.detailsTitle}>
        {stack.olderSettings && <p className="border-b px-5 py-3 text-caption text-muted">{t.olderSettingsMore}</p>}
        <Facts
          items={[
            { label: t.customer, value: stack.organizationName },
            { label: t.template, value: format(m.admin.sites.templateVersion, { name: stack.templateName, version: stack.versionNumber }) },
            { label: t.address, value: stack.primaryHostname ?? t.noAddress },
            ...(stack.hostHostname
              ? [
                  {
                    label: m.admin.sites.colHost,
                    value: stack.hostId ? (
                      <Link
                        href={`/admin/hosts/${encodeURIComponent(stack.hostId)}`}
                        className={cn("font-mono text-foreground hover:underline", FOCUS_RING)}
                      >
                        {stack.hostHostname}
                      </Link>
                    ) : (
                      <span className="font-mono">{stack.hostHostname}</span>
                    ),
                    ...(stack.faultDomainName ? { context: stack.faultDomainName } : {}),
                  },
                ]
              : []),
          ]}
        />
      </Panel>
      <Panel title={t.componentsTitle} description={t.componentsHint}>
        <p className="border-b px-5 py-3 text-caption text-muted">{t.componentsHintMore}</p>
        <AdminAppStackComponents stackId={stack.id} components={stack.components} status={stack.status} csrfToken={session.csrfToken} />
      </Panel>
      {choice && targets ? (
        <AppStackBackupDestinations stackId={stack.id} csrfToken={session.csrfToken} saved={choice.targetIds} targets={targets.targets} />
      ) : (
        <Panel title={t.destinations.title}>
          <div className="p-5">
            <ErrorState title={t.destinations.loadFailed} body={t.destinations.loadFailedBody} />
          </div>
        </Panel>
      )}
      <Panel title={t.logsTitle} description={t.logsHint}>
        <p className="border-b px-5 py-3 text-caption text-muted">{t.logsHintMore}</p>
        <div className="p-5">
          <AppStackLogs
            orgId={stack.organizationId}
            stackId={stack.id}
            componentKeys={stack.components.map((c) => c.key)}
            basePath={`/api/admin/app-stacks/${stack.id}`}
          />
        </div>
      </Panel>
      <Panel title={t.files.title} description={t.files.hint}>
        <p className="border-b px-5 py-3 text-caption text-muted">{t.files.hintMore}</p>
        <div className="p-5">
          <AdminAppStackFiles stackId={stack.id} status={stack.status} volumes={stack.volumes} csrfToken={session.csrfToken} />
        </div>
      </Panel>
      <Panel title={t.backups.title}>
        <AdminAppStackBackups
          stackId={stack.id}
          csrfToken={session.csrfToken}
          initial={backups}
          note={download === "gone" || download === "failed" ? download : null}
        />
      </Panel>
    </div>
  );
}
