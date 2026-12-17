import { AppStackBackups } from "@/components/app-stacks/app-stack-backups";
import { AppStackSecrets } from "@/components/app-stacks/app-stack-secrets";
import { AppStackData } from "@/components/app-stacks/app-stack-sections";
import { hasLinkedDatabases } from "@/components/app-stacks/app-stack-view";
import { ManagedServicesPanel } from "@/components/app-stacks/managed-services-panel";
import {
  fetchServerOrgAppStackBackups,
  fetchServerOrgAppStackBackupSchedule,
  fetchServerOrgAppStackLinks,
  fetchServerOrgAppStackManagedServicesResult,
  fetchServerOrgManagedServicesResult,
} from "@/lib/server-api";
import { pageTitle } from "@/lib/page-title";
import { loadStack } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.data);

export default async function AppStackDataPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, m, orgId, ids, stale, canChange } = r;
  const [backups, backupSchedule, links, managedServicesRes, bindingsRes] = await Promise.all([
    fetchServerOrgAppStackBackups(orgId, stackId),
    fetchServerOrgAppStackBackupSchedule(orgId, stackId),
    fetchServerOrgAppStackLinks(orgId, stackId),
    fetchServerOrgManagedServicesResult(orgId),
    fetchServerOrgAppStackManagedServicesResult(orgId, stackId),
  ]);
  return (
    <div className="space-y-6">
      <AppStackData volumes={s.volumes} m={m} />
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
      <ManagedServicesPanel
        {...ids}
        initialServices={managedServicesRes.ok ? managedServicesRes.data : []}
        initialBindings={bindingsRes.ok ? bindingsRes.data : []}
        canUpdate={canChange}
        readFailed={!managedServicesRes.ok}
        bindingsReadFailed={!bindingsRes.ok}
      />
    </div>
  );
}
