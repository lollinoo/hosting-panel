import type { HaTier } from "@hosting-panel/contracts";
import { AppStackDelete } from "@/components/app-stacks/app-stack-delete";
import { AppStackSettings } from "@/components/app-stacks/app-stack-sections";
import { WorkloadHaPanel } from "@/components/app-stacks/workload-ha-panel";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";
import { fetchServerOrgAppStackReplicasResult } from "@/lib/server-api";
import { loadStack } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.settings);

export default async function AppStackSettingsPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, orgId, ids, canChange } = r;
  const d = m.apps.detail;
  const replicasRes = await fetchServerOrgAppStackReplicasResult(orgId, stackId);
  const stackHa = s as typeof s & {
    haTier?: HaTier;
    desiredReplicas?: number;
    fencingEpoch?: number;
    nodePoolId?: string | null;
  };
  const haData = replicasRes.ok ? replicasRes.data : null;

  return (
    <div className="space-y-6">
      <AppStackSettings parameters={s.parameters} m={m} />
      <WorkloadHaPanel
        {...ids}
        initialHaTier={haData?.haTier ?? stackHa.haTier}
        initialDesiredReplicas={haData?.desiredReplicas ?? stackHa.desiredReplicas}
        initialFencingEpoch={haData?.fencingEpoch ?? stackHa.fencingEpoch}
        initialNodePoolId={haData?.nodePoolId ?? stackHa.nodePoolId ?? null}
        initialReplicas={haData?.replicas ?? []}
        usesLocalPosixStorage={s.volumes.length > 0}
        canUpdate={canChange}
        readFailed={!replicasRes.ok}
      />
      <Panel
        title={d.section.danger}
        description={d.section.dangerHint}
        className="border-down/30"
        actions={<AppStackDelete {...ids} stackName={s.name} hasData={s.volumes.length > 0} status={s.status} actions={s.allowedActions} />}
      />
    </div>
  );
}
