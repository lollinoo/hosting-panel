import { AppStackDelete } from "@/components/app-stacks/app-stack-delete";
import { AppStackSettings } from "@/components/app-stacks/app-stack-sections";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";
import { loadStack } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.settings);

export default async function AppStackSettingsPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, ids } = r;
  const d = m.apps.detail;
  return (
    <div className="space-y-6">
      <AppStackSettings parameters={s.parameters} m={m} />
      <Panel
        title={d.section.danger}
        description={d.section.dangerHint}
        className="border-down/30"
        actions={<AppStackDelete {...ids} stackName={s.name} hasData={s.volumes.length > 0} status={s.status} actions={s.allowedActions} />}
      />
    </div>
  );
}
