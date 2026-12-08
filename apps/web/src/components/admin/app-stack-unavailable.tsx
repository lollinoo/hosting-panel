import type { Messages } from "@/i18n";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/states";
import { PageLoadError } from "@/components/shared/page-notice";

/** In place of an administrator's page of an application that could not be read: applications are off here, or the read failed. */
export function AppStackUnavailable({ m, code }: { m: Messages; code?: string }) {
  if (code === "NOT_SUPPORTED")
    return (
      <div className="space-y-6">
        <PageHeader title={m.admin.appStack.title} />
        <EmptyState title={m.admin.appStack.notAvailable} />
      </div>
    );
  return <PageLoadError title={m.admin.appStack.title} m={m} />;
}
