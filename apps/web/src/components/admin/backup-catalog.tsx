"use client";

import { useState, type ReactNode } from "react";
import { CalendarClock, Cloud, HardDrive, LifeBuoy, Settings2 } from "lucide-react";
import type {
  AdminSiteBackupStatusDto,
  BackupPolicyDto,
  BackupSettingsDto,
  BackupTargetsDto,
  HostDto,
} from "@hosting-panel/contracts";
import { BackupNotAvailable } from "@/components/admin/backup-not-available";
import { BackupPolicyForm } from "@/components/admin/backup-policy";
import { RecoveryKit } from "@/components/admin/recovery-kit";
import { BackupSettings } from "@/components/admin/backup-settings";
import { formatLocalHour, formatUtcHour } from "@/components/admin/backup-settings-lib";
import { BackupTargets } from "@/components/admin/backup-targets";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CatalogList, CatalogRow, CatalogSection, SummaryCard } from "@/components/ui/catalog";
import { Drawer } from "@/components/ui/drawer";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";

type BackupDrawer = null | "destinations" | "s3" | "policy" | "recovery";

/**
 * Unified Admin Backups page in Catalog + Drawer layout:
 * summary strip + compact catalog rows opening real Destinations, S3 Archive,
 * Schedule/Policy, and Disaster Recovery panels inside right-side Drawers,
 * with the live hosted-sites backups table directly below.
 */
export function BackupCatalog({
  csrfToken,
  initialSettings,
  initialSites,
  initialTargets,
  initialSitePolicy,
  initialPanelPolicy,
  localAvailable,
  recoveryContent,
  initialDrawer = null,
  hosts = [],
}: {
  csrfToken: string;
  initialSettings: BackupSettingsDto | null;
  initialSites: AdminSiteBackupStatusDto[] | null;
  initialTargets: BackupTargetsDto | null;
  initialSitePolicy: BackupPolicyDto | null;
  initialPanelPolicy: BackupPolicyDto | null;
  localAvailable: boolean;
  recoveryContent: ReactNode;
  initialDrawer?: BackupDrawer;
  hosts?: readonly HostDto[];
}) {
  const m = useMessages();
  const t = m.admin.backups;
  const c = m.admin.catalog.backups;
  const common = m.admin.catalog.common;
  const locale = useLocale();
  const [drawer, setDrawer] = useState<BackupDrawer>(initialDrawer);

  if (initialSettings?.available === false) {
    return <BackupNotAvailable t={t} />;
  }

  const activeTargets = (initialTargets?.targets ?? []).filter((x) => !x.archivedAt);
  const enabledTargets = activeTargets.filter((x) => x.enabled);
  const hasLocalTarget = activeTargets.some((x) => x.kind === "local");
  const scheduleHour = initialSitePolicy?.scheduleHourUtc ?? initialSettings?.scheduleHourUtc ?? 2;
  const retentionDays = initialSitePolicy?.retentionDays ?? initialSettings?.retentionDays ?? 14;
  const hourLabel = `${formatUtcHour(scheduleHour)} UTC (${formatLocalHour(scheduleHour, locale)})`;

  const renderCatalogHeader = (
    settings: BackupSettingsDto | null,
    sites: AdminSiteBackupStatusDto[] | null,
    destinations?: "offsite" | "localOnly" | "none",
  ) => {
    const failingCount = (sites ?? []).filter((s) => s.lastStatus === "failed" || s.lastStatus === "partial").length;
    const hasFailingSites = failingCount > 0;
    const sitesHealthText = hasFailingSites ? format(c.sitesIssuesCount, { count: failingCount }) : c.allHealthy;
    const statusTone: Tone =
      destinations === "offsite"
        ? settings?.lastTest?.outcome === "failed"
          ? "warn"
          : "ok"
        : destinations === "localOnly"
          ? "warn"
          : settings?.configured
            ? "ok"
            : "idle";
    const statusLabel =
      destinations === "offsite"
        ? settings?.lastTest?.outcome === "failed"
          ? t.state.pill.testFailed
          : t.state.pill.working
        : destinations === "localOnly"
          ? t.state.pill.localOnly
          : settings?.configured
            ? t.state.pill.working
            : t.state.pill.notSetUp;

    return (
      <div className="space-y-5">
        {localAvailable || hasLocalTarget ? (
          <Alert role="note">
            <AlertDescription>{t.localWarning}</AlertDescription>
          </Alert>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-3">
          <SummaryCard label={c.summaryStatus}>
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
              <span className="text-caption text-muted">{hourLabel}</span>
            </div>
          </SummaryCard>
          <SummaryCard
            label={c.summaryDestinations}
            action={
              <Button type="button" variant="outline" size="sm" onClick={() => setDrawer("destinations")}>
                {common.manage}
              </Button>
            }
          >
            <p className="text-body font-semibold tabular-nums text-foreground">
              {format(c.destinationsCount, { count: enabledTargets.length })}
            </p>
          </SummaryCard>
          <SummaryCard label={c.summarySites}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-body font-semibold tabular-nums text-foreground">{sites ? sites.length : "-"}</span>
              {sites && sites.length > 0 ? (
                <StatusPill tone={hasFailingSites ? "down" : "ok"}>{sitesHealthText}</StatusPill>
              ) : null}
            </div>
          </SummaryCard>
        </div>

        <CatalogSection title={c.configTitle} description={c.configDesc}>
          <CatalogList>
            <CatalogRow
              icon={<HardDrive className="size-5" aria-hidden />}
              highlighted={enabledTargets.length > 0}
              title={c.destinationsRowTitle}
              meta={
                enabledTargets.length > 0 ? (
                  enabledTargets.map((tgt) => <Tag key={tgt.id}>{tgt.name}</Tag>)
                ) : (
                  <StatusPill tone="idle">{common.notConfigured}</StatusPill>
                )
              }
              summary={c.destinationsRowDesc}
              actions={
                <Button type="button" variant="outline" onClick={() => setDrawer("destinations")}>
                  <Settings2 className="size-3.5" aria-hidden />
                  {c.manageDestinations}
                </Button>
              }
            />

            <CatalogRow
              icon={<Cloud className="size-5" aria-hidden />}
              highlighted={Boolean(settings?.configured)}
              title={c.legacyRowTitle}
              meta={
                settings?.configured ? (
                  <>
                    <StatusPill tone={settings.lastTest?.outcome === "failed" ? "warn" : "ok"}>
                      {settings.lastTest?.outcome === "failed" ? t.state.pill.testFailed : common.active}
                    </StatusPill>
                    {settings.bucket ? <Tag>{settings.bucket}</Tag> : null}
                  </>
                ) : (
                  <StatusPill tone="idle">{common.notConfigured}</StatusPill>
                )
              }
              summary={settings?.endpoint ?? c.legacyRowDesc}
              actions={
                <Button
                  type="button"
                  variant={settings?.configured ? "outline" : "default"}
                  onClick={() => setDrawer("s3")}
                >
                  <Settings2 className="size-3.5" aria-hidden />
                  {c.manageLegacy}
                </Button>
              }
            />

            <CatalogRow
              icon={<CalendarClock className="size-5" aria-hidden />}
              highlighted
              title={c.policyRowTitle}
              meta={
                <>
                  <Tag>{hourLabel}</Tag>
                  <Tag>{format(c.retentionLabel, { days: retentionDays })}</Tag>
                </>
              }
              summary={c.policyRowDesc}
              actions={
                <Button type="button" variant="outline" onClick={() => setDrawer("policy")}>
                  <Settings2 className="size-3.5" aria-hidden />
                  {c.managePolicy}
                </Button>
              }
            />

            <CatalogRow
              icon={<LifeBuoy className="size-5" aria-hidden />}
              title={c.recoveryRowTitle}
              summary={c.recoveryRowDesc}
              actions={
                <Button type="button" variant="outline" onClick={() => setDrawer("recovery")}>
                  {c.openRecovery}
                </Button>
              }
            />
          </CatalogList>
        </CatalogSection>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {initialSettings ? (
        <BackupSettings
          csrfToken={csrfToken}
          initial={initialSettings}
          sites={initialSites}
          targets={initialTargets?.targets ?? null}
          hosts={hosts}
          catalog={{
            s3DrawerOpen: drawer === "s3",
            onS3DrawerOpenChange: (open) => setDrawer(open ? "s3" : null),
            renderHeader: ({ data, sites, destinations }) => renderCatalogHeader(data, sites, destinations),
          }}
        />
      ) : (
        <>
          <Alert variant="destructive" role="alert">
            <AlertDescription>{m.errors.generic}</AlertDescription>
          </Alert>
          {renderCatalogHeader(null, initialSites)}
        </>
      )}

      <Drawer
        open={drawer === "destinations"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={t.tabs.destinations}
        description={c.destinationsRowDesc}
        className="max-w-2xl"
      >
        {initialTargets ? (
          <BackupTargets csrfToken={csrfToken} initial={initialTargets} localAvailable={localAvailable} hosts={hosts} />
        ) : (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{t.targets.loadFailed}</AlertDescription>
          </Alert>
        )}
      </Drawer>

      <Drawer
        open={drawer === "policy"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={t.tabs.policy}
        description={c.policyRowDesc}
        className="max-w-2xl"
      >
        {initialSitePolicy && initialPanelPolicy && initialTargets ? (
          <BackupPolicyForm
            csrfToken={csrfToken}
            siteDefault={initialSitePolicy}
            panel={initialPanelPolicy}
            targets={initialTargets.targets}
          />
        ) : (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{t.policy.loadFailed}</AlertDescription>
          </Alert>
        )}
      </Drawer>

      <Drawer
        open={drawer === "recovery"}
        onOpenChange={(open) => !open && setDrawer(null)}
        title={t.tabs.recovery}
        description={c.recoveryRowDesc}
        className="max-w-2xl"
      >
        <RecoveryKit csrfToken={csrfToken} />
        {recoveryContent}
      </Drawer>
    </div>
  );
}
