import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import {
  fetchServerAdminBackupPolicy,
  fetchServerAdminBackups,
  fetchServerAdminBackupSites,
  fetchServerAdminBackupTargets,
  fetchServerMe,
} from "@/lib/server-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { LinkTabs } from "@/components/ui/tabs";
import { BackupDisasterRecovery } from "@/components/admin/backup-disaster-recovery";
import { BackupNotAvailable } from "@/components/admin/backup-not-available";
import { BackupPolicyForm } from "@/components/admin/backup-policy";
import { BackupSettings } from "@/components/admin/backup-settings";
import { BackupTargets } from "@/components/admin/backup-targets";

export const dynamic = "force-dynamic";

/** One title for every tab: the tab is the page the person is on, and its name is on the strip. */
export const generateMetadata = () => pageTitle((m) => m.admin.backups.title);

const TABS = ["destinations", "policy", "recovery"] as const;
type Tab = (typeof TABS)[number];

const tabOf = (raw: string | string[] | undefined): Tab => TABS.find((x) => x === raw) ?? "destinations";

/** A secondary read that fails (or throws) leaves its own block empty; a dead session still redirects. */
async function optional<T>(read: Promise<T | null>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (String((error as { digest?: unknown } | null)?.digest ?? "").startsWith("NEXT_REDIRECT")) throw error;
    return null;
  }
}

/** The administrator's backups: destinations, policy and what to do if the server is lost, one tab per page load. */
export default async function AdminBackupsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const tab = tabOf((await searchParams)?.tab);
  const [m] = await Promise.all([getRequestLocale().then(getMessages)]);
  const t = m.admin.backups;
  const failed = (text: string) => (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{text}</AlertDescription>
    </Alert>
  );

  // A server that cannot make backups says so on every tab, and shows nothing else beside the tabs. A read that
  // failed says nothing about it, so the tab keeps what it can show.
  const notAvailable = (settings: { available: boolean } | null) => settings?.available === false;

  let body;
  if (tab === "destinations") {
    const [settings, sites, targets, me] = await Promise.all([
      fetchServerAdminBackups(),
      fetchServerAdminBackupSites(),
      optional(fetchServerAdminBackupTargets()),
      optional(fetchServerMe()),
    ]);
    body = notAvailable(settings) ? (
      <BackupNotAvailable t={t} />
    ) : (
      <>
        {settings ? (
          <BackupSettings csrfToken={session.csrfToken} initial={settings} sites={sites} targets={targets?.targets ?? null} />
        ) : (
          failed(m.errors.generic)
        )}
        {targets ? (
          <BackupTargets
            csrfToken={session.csrfToken}
            initial={targets}
            localAvailable={me?.platformCapabilities.localBackupTargetsAvailable === true}
          />
        ) : (
          failed(t.targets.loadFailed)
        )}
      </>
    );
  } else if (tab === "policy") {
    const [siteDefault, panel, targets, settings] = await Promise.all([
      optional(fetchServerAdminBackupPolicy("default")),
      optional(fetchServerAdminBackupPolicy("panel")),
      optional(fetchServerAdminBackupTargets()),
      optional(fetchServerAdminBackups()),
    ]);
    body = notAvailable(settings) ? (
      <BackupNotAvailable t={t} />
    ) : siteDefault && panel && targets ? (
      <BackupPolicyForm csrfToken={session.csrfToken} siteDefault={siteDefault} panel={panel} targets={targets.targets} />
    ) : (
      failed(t.policy.loadFailed)
    );
  } else {
    const [targets, settings] = await Promise.all([optional(fetchServerAdminBackupTargets()), optional(fetchServerAdminBackups())]);
    body = notAvailable(settings) ? (
      <BackupNotAvailable t={t} />
    ) : targets ? (
      <BackupDisasterRecovery m={m} targets={targets.targets} />
    ) : (
      failed(t.targets.loadFailed)
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <LinkTabs
        label={t.tabs.label}
        items={TABS.map((x) => ({ href: `/admin/backups?tab=${x}`, label: t.tabs[x], current: x === tab }))}
      />
      {body}
    </div>
  );
}
