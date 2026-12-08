import { AppStackTasks } from "@/components/app-stacks/app-stack-tasks";
import { AppStackHistory } from "@/components/app-stacks/app-stack-sections";
import { fetchServerOrgAppStackDeployments, fetchServerOrgAppStackTasks } from "@/lib/server-api";
import { pageTitle } from "@/lib/page-title";
import { loadStack, Section } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.tasks);

export default async function AppStackTasksPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, locale, orgId, ids } = r;
  const [deployments, tasks] = await Promise.all([fetchServerOrgAppStackDeployments(orgId, stackId), fetchServerOrgAppStackTasks(orgId, stackId)]);
  const d = m.apps.detail;
  return (
    <div className="space-y-8">
      <Section id="tasks" title={d.section.tasks}>
        {tasks === null ? (
          <p className="text-sm text-muted-foreground">{d.sectionError}</p>
        ) : tasks.tasks.length === 0 ? (
          <p className="text-sm text-muted-foreground">{m.apps.tasks.none}</p>
        ) : (
          <AppStackTasks {...ids} initial={tasks.tasks} run={tasks.run} canControl={s.can.control} />
        )}
      </Section>
      <Section id="history" title={d.section.history}>
        <AppStackHistory deployments={deployments} m={m} locale={locale} />
      </Section>
    </div>
  );
}
