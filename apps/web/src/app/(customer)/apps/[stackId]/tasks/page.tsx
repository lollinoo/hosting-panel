import { AppStackTasks } from "@/components/app-stacks/app-stack-tasks";
import { AppStackHistory } from "@/components/app-stacks/app-stack-sections";
import { fetchServerOrgAppStackDeployments, fetchServerOrgAppStackTasks } from "@/lib/server-api";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";
import { loadStack } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.tasks);

export default async function AppStackTasksPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, locale, orgId, ids } = r;
  const [deployments, tasks] = await Promise.all([fetchServerOrgAppStackDeployments(orgId, stackId), fetchServerOrgAppStackTasks(orgId, stackId)]);
  const d = m.apps.detail;
  return (
    <div className="space-y-6">
      {tasks === null ? (
        <Panel title={d.section.tasks}>
          <p className="px-5 py-4 text-body text-muted">{d.sectionError}</p>
        </Panel>
      ) : tasks.tasks.length === 0 ? (
        <Panel title={d.section.tasks}>
          <p className="px-5 py-4 text-body text-muted">{m.apps.tasks.none}</p>
        </Panel>
      ) : (
        <AppStackTasks {...ids} initial={tasks.tasks} run={tasks.run} canControl={s.can.control} />
      )}
      <AppStackHistory deployments={deployments} m={m} locale={locale} />
    </div>
  );
}
