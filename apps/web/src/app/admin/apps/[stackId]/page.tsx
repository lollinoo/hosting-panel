import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import {
  fetchServerAdminAppStack,
  fetchServerAdminAppStackBackups,
  fetchServerAdminAppStackBackupTargets,
  fetchServerAdminBackupTargets,
} from "@/lib/server-api";
import { Badge } from "@/components/ui/badge";
import { APP_STACK_STATUS_TONE, COMPONENT_HEALTH_TONE } from "@/components/app-stacks/app-stack-view";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AppStackBackupDestinations } from "@/components/admin/app-stack-backup-destinations";
import { AppStackUnavailable } from "@/components/admin/app-stack-unavailable";
import { AdminAppStackBackups } from "@/components/app-stacks/admin-app-stack-backups";
import { AdminAppStackRecreate } from "@/components/app-stacks/admin-app-stack-recreate";
import { AdminAppStackFiles } from "@/components/admin/app-stack-files";
import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";

export const dynamic = "force-dynamic";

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
      <Link href="/admin/sites" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft aria-hidden className="h-4 w-4" />
        {t.back}
      </Link>
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-bold tracking-tight">{stack.name}</h1>
          <Badge variant={APP_STACK_STATUS_TONE[stack.status]}>{m.admin.appTemplates.stackStatus[stack.status]}</Badge>
        </div>
        <dl className="mt-2 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">{t.customer}</dt>
          <dd>{stack.organizationName}</dd>
          <dt className="text-muted-foreground">{t.template}</dt>
          <dd>{format(m.admin.sites.templateVersion, { name: stack.templateName, version: stack.versionNumber })}</dd>
          <dt className="text-muted-foreground">{t.address}</dt>
          <dd>{stack.primaryHostname ?? t.noAddress}</dd>
        </dl>
        {stack.olderSettings && <p className="mt-2 text-sm text-muted-foreground">{t.olderSettings}</p>}
      </div>
      <Card>
        <CardHeader>
          <CardTitle>{t.componentsTitle}</CardTitle>
          <CardDescription>{t.componentsHint}</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.colComponent}</TableHead>
                <TableHead>{t.colHealth}</TableHead>
                <TableHead>{t.colActions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {stack.components.map((c) => (
                <TableRow key={c.key}>
                  <TableCell className="font-mono">{c.key}</TableCell>
                  <TableCell>
                    <Badge variant={COMPONENT_HEALTH_TONE[c.health]}>{m.apps.health[c.health]}</Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button asChild size="sm" variant="outline">
                        <Link href={`/admin/apps/${stack.id}/terminal/${c.key}`} aria-label={format(t.terminalAria, { component: c.key })}>
                          {t.terminalLink}
                        </Link>
                      </Button>
                      {/* Only a component that can write to its own files has anything to free (ADR-0041). */}
                      {c.profile === "standard" && (
                        <AdminAppStackRecreate stackId={stack.id} componentKey={c.key} csrfToken={session.csrfToken} status={stack.status} />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="mt-3 text-sm text-muted-foreground">{t.recreate.hint}</p>
        </CardContent>
      </Card>
      {choice && targets ? (
        <AppStackBackupDestinations stackId={stack.id} csrfToken={session.csrfToken} saved={choice.targetIds} targets={targets.targets} />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>{t.destinations.title}</CardTitle>
            <CardDescription>{t.destinations.loadFailed}</CardDescription>
          </CardHeader>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>{t.logsTitle}</CardTitle>
          <CardDescription>{t.logsHint}</CardDescription>
        </CardHeader>
        <CardContent>
          <AppStackLogs
            orgId={stack.organizationId}
            stackId={stack.id}
            componentKeys={stack.components.map((c) => c.key)}
            basePath={`/api/admin/app-stacks/${stack.id}`}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t.files.title}</CardTitle>
          <CardDescription>{t.files.hint}</CardDescription>
        </CardHeader>
        <CardContent>
          <AdminAppStackFiles stackId={stack.id} status={stack.status} volumes={stack.volumes} csrfToken={session.csrfToken} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t.backups.title}</CardTitle>
        </CardHeader>
        <CardContent>
          <AdminAppStackBackups
            stackId={stack.id}
            csrfToken={session.csrfToken}
            initial={backups}
            note={download === "gone" || download === "failed" ? download : null}
          />
        </CardContent>
      </Card>
    </div>
  );
}
