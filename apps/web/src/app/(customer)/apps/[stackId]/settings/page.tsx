import { AppStackDelete } from "@/components/app-stacks/app-stack-delete";
import { AppStackSettings } from "@/components/app-stacks/app-stack-sections";
import { pageTitle } from "@/lib/page-title";
import { loadStack, Section } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.settings);

export default async function AppStackSettingsPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, ids } = r;
  const d = m.apps.detail;
  return (
    <div className="space-y-8">
      <Section id="settings" title={d.section.settings}>
        <AppStackSettings parameters={s.parameters} m={m} />
      </Section>
      <Section id="danger" title={d.section.danger}>
        <AppStackDelete {...ids} stackName={s.name} hasData={s.volumes.length > 0} status={s.status} actions={s.allowedActions} />
      </Section>
    </div>
  );
}
