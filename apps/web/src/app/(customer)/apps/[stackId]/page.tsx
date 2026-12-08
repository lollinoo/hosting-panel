import { APP_BUILT_IN_WORDPRESS_TEMPLATE_ID } from "@hosting-panel/contracts";
import { AppStackActions } from "@/components/app-stacks/app-stack-actions";
import { AppStackLinks } from "@/components/app-stacks/app-stack-links";
import { AppStackComponents, AppStackResources } from "@/components/app-stacks/app-stack-sections";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { format } from "@/i18n";
import { fetchServerOrgAppStackLinks } from "@/lib/server-api";
import { pageTitle } from "@/lib/page-title";
import { loadStack, Section } from "./stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.overview);

export default async function AppStackPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, locale, orgId, ids, changing, canChange } = r;
  const links = await fetchServerOrgAppStackLinks(orgId, stackId);
  const d = m.apps.detail;
  // The version that runs: after a change that failed once its components were being created, not the one asked for.
  const shown = s.installed ?? { templateVersionNumber: s.templateVersionNumber, revisionNumber: s.revisionNumber };

  return (
    <div className="space-y-8">
      <section aria-labelledby="app-title" className="space-y-3">
        <p className="text-sm text-muted-foreground">{format(d.versionLine, { name: s.templateName, n: shown.templateVersionNumber })}</p>
        {shown.revisionNumber !== null && <p className="text-sm text-muted-foreground">{format(d.releaseLine, { n: shown.revisionNumber })}</p>}
        {/* Hidden while a change runs (a busy status, or `unknown` with its outcome in doubt), not while a task, a backup or a
            restore holds an operation: those change no version (issue #205). */}
        {s.installed && !changing && s.revisionNumber !== null && (
          <p className="text-sm">{format(d.notInstalledLine, { version: s.templateVersionNumber, release: s.revisionNumber })}</p>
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
      <Section id="components" title={d.section.components}>
        <AppStackComponents components={s.components} m={m} locale={locale} />
      </Section>
      <Section id="links" title={s.isDatabase ? d.section.connection : d.section.links}>
        <AppStackLinks {...ids} initial={links} canUpdate={canChange} />
      </Section>
      <Section id="resources" title={d.section.resources}>
        <AppStackResources cpuMilli={s.cpuMilli} memoryBytes={s.memoryBytes} components={s.components} m={m} locale={locale} />
      </Section>
    </div>
  );
}
