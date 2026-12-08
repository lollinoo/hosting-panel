import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";
import { loadStack } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.logs);

export default async function AppStackLogsPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  return (
    <Panel title={r.m.apps.detail.section.logs}>
      <div className="px-5 py-4">
        <AppStackLogs orgId={r.orgId} stackId={stackId} componentKeys={r.s.components.map((c) => c.key)} />
      </div>
    </Panel>
  );
}
