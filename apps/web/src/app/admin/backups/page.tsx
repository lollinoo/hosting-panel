import { redirect } from "next/navigation";
import { BackupCatalog } from "@/components/admin/backup-catalog";
import { BackupDisasterRecovery } from "@/components/admin/backup-disaster-recovery";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import {
  fetchServerAdminBackupPolicy,
  fetchServerAdminBackups,
  fetchServerAdminBackupSites,
  fetchServerAdminBackupTargets,
  fetchServerHosts,
  fetchServerMe,
} from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.backups.title);

const DRAWER_TABS = ["destinations", "policy", "recovery"] as const;

function drawerFromTab(raw: string | string[] | undefined): "destinations" | "policy" | "recovery" | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return DRAWER_TABS.find((x) => x === value) ?? null;
}

/** A secondary read that fails (or throws) leaves its own block empty; a dead session still redirects. */
async function optional<T>(read: Promise<T | null>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (String((error as { digest?: unknown } | null)?.digest ?? "").startsWith("NEXT_REDIRECT")) throw error;
    return null;
  }
}

/** Unified administrator backups page in Catalog + Drawer layout. */
export default async function AdminBackupsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const initialDrawer = drawerFromTab((await searchParams)?.tab);
  const [m, settings, sites, targets, siteDefault, panel, me, hosts] = await Promise.all([
    getRequestLocale().then(getMessages),
    optional(fetchServerAdminBackups()),
    optional(fetchServerAdminBackupSites()),
    optional(fetchServerAdminBackupTargets()),
    optional(fetchServerAdminBackupPolicy("default")),
    optional(fetchServerAdminBackupPolicy("panel")),
    optional(fetchServerMe()),
    optional(fetchServerHosts()),
  ]);
  const t = m.admin.backups;

  const recoveryContent = targets ? (
    <BackupDisasterRecovery m={m} targets={targets.targets} />
  ) : (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{t.targets.loadFailed}</AlertDescription>
    </Alert>
  );

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <BackupCatalog
        csrfToken={session.csrfToken}
        initialSettings={settings}
        initialSites={sites}
        initialTargets={targets}
        initialSitePolicy={siteDefault}
        initialPanelPolicy={panel}
        localAvailable={me?.platformCapabilities.localBackupTargetsAvailable === true}
        recoveryContent={recoveryContent}
        initialDrawer={initialDrawer}
        hosts={hosts ?? []}
      />
    </div>
  );
}
