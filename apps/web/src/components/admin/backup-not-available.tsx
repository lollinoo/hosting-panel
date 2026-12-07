import { ArchiveX } from "lucide-react";
import { EmptyState } from "@/components/ui/states";
import type { Messages } from "@/i18n";

/**
 * What every tab of the Backups page is when this server cannot make backups: this one block, and nothing else. A form
 * that cannot save, a table of destinations and a key notice for backups that do not exist would only mislead.
 */
export function BackupNotAvailable({ t }: { t: Messages["admin"]["backups"] }) {
  return <EmptyState icon={ArchiveX} title={t.state.notAvailableTitle} body={t.state.notAvailable} />;
}
