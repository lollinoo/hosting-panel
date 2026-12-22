import { PANEL_CONTAINERS, type AdminAlertDto, type AlertSeverity } from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { formatSize } from "@/lib/file-browser";

/** A date and time with its zone: the server formats it, so the browser's zone may differ. */
export function formatZonedDate(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(locale, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}

/** The time of day with its zone, for a line that says when something was checked; an unreadable date is shown as it came. */
export function formatZonedTime(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}

/** The highest severity among the alerts, or null when there are none. */
export const worstSeverity = (alerts: readonly AdminAlertDto[]): AlertSeverity | null =>
  alerts.length === 0 ? null : alerts.some((a) => a.severity === "critical") ? "critical" : "warning";

/** The full sentence of an alert, with its next step; an unknown kind gets a neutral sentence. */
export function alertText(m: Messages, a: AdminAlertDto): string {
  const t = m.admin.health;
  const date = (iso: string | null) => (iso ? formatZonedDate(iso, m.common.dateLocale) : t.unknownDate);
  const problem = (p: string | null) => {
    const names = m.admin.sites.alertsProblem as Record<string, string>;
    return p && Object.hasOwn(names, p) ? names[p]! : names.other!;
  };
  const what = (kind: string, site: string | null) => (site ? format(t.operationOn, { kind, site }) : kind);
  switch (a.kind) {
    case "disk_high":
      return format(t.alerts.disk_high, { paths: a.details.paths.map((p) => t.disks[p]).join(", "), percent: a.details.usedPercent });
    case "certificate_expiring":
      return format(t.alerts.certificate_expiring, { host: a.details.hostname, site: a.details.siteName, date: date(a.details.expiresAt) })
        + (a.details.problem ? format(t.certificateProblem, { problem: problem(a.details.problem) }) : "");
    case "certificate_not_issued":
      return format(t.alerts.certificate_not_issued, { host: a.details.hostname, site: a.details.siteName, problem: problem(a.details.problem) });
    case "branding_domain_unavailable":
      return format(t.alerts.branding_domain_unavailable, { host: a.details.hostname });
    case "panel_certificate_expiring":
      return format(t.alerts.panel_certificate_expiring, { host: a.details.hostname, date: date(a.details.expiresAt) });
    case "manual_certificate_expiring":
      return format(t.alerts.manual_certificate_expiring, { name: a.details.certificateName, date: date(a.details.notAfter) });
    case "backup_failed":
      return format(t.alerts.backup_failed, { site: a.details.siteName, date: date(a.details.failedAt) });
    case "panel_backup_failed":
      return format(t.alerts.panel_backup_failed, { date: date(a.details.failedAt) });
    case "backup_storage_test_failed":
      return format(t.alerts.backup_storage_test_failed, { date: date(a.details.testedAt) });
    case "backup_site_without_target":
      return format(t.alerts.backup_site_without_target, { site: a.details.siteName });
    case "panel_backup_without_target":
      return t.alerts.panel_backup_without_target;
    case "backup_partial":
      return format(t.alerts.backup_partial, { site: a.details.siteName, date: date(a.details.at) });
    case "backup_target_space_low":
      return format(t.alerts.backup_target_space_low, {
        free: formatSize(a.details.availableBytes, m.common.dateLocale),
        total: formatSize(a.details.totalBytes, m.common.dateLocale),
      });
    case "component_down": {
      const d = a.details;
      return format(t.alerts.component_down, {
        part: t.components[d.component], state: t.states[d.state], reason: d.reason ? t.reasons[d.reason] : t.states.unknown, fix: t.fix[d.component],
      });
    }
    case "site_container_down":
      // R191 1.1: Restart on the site row recreates a missing container.
      return a.details.observed === "missing"
        ? format(t.siteContainerMissing, { site: a.details.siteName })
        : format(t.alerts.site_container_down, { site: a.details.siteName, observed: t.seen[a.details.observed] });
    case "restore_undo_incomplete":
      return format(t.alerts.restore_undo_incomplete, { site: a.details.siteName, date: date(a.details.failedAt) });
    case "restore_stuck":
      return format(t.alerts.restore_stuck, { site: a.details.siteName ?? a.details.operationId, date: date(a.details.startedAt) });
    case "operation_unknown":
    case "operation_stuck":
      return format(t.alerts[a.kind], { id: a.details.operationId, what: what(a.details.kind, a.details.siteName), date: date(a.since) });
    case "app_writable_layer_large":
      return format(t.alerts.app_writable_layer_large, {
        app: a.details.stackName, component: a.details.componentKey, size: formatSize(a.details.writableBytes, m.common.dateLocale),
      });
    case "app_backup_failed":
      return format(t.alerts.app_backup_failed, {
        app: a.details.stackName,
        customer: a.details.organizationName ?? t.unassigned,
        why: format(t.appBackupWhy[a.details.reason], { date: date(a.details.at) }),
      });
    case "app_stack_down":
      return format(t.alerts.app_stack_down, {
        app: a.details.stackName,
        customer: a.details.organizationName ?? t.unassigned,
        why: t.appStackDownWhy[a.details.status],
      });
    case "app_certificate_expiring":
      return format(t.alerts.app_certificate_expiring, { host: a.details.hostname, app: a.details.stackName, date: date(a.details.expiresAt) })
        + (a.details.problem ? format(t.certificateProblem, { problem: problem(a.details.problem) }) : "");
    case "app_certificate_not_issued":
      return format(t.alerts.app_certificate_not_issued, { host: a.details.hostname, app: a.details.stackName, problem: problem(a.details.problem) });
    case "node_failover_triggered":
      return format(t.alerts.node_failover_triggered, {
        name: a.details.name,
        host: a.details.host,
        queued: a.details.queuedFailovers,
        degraded: a.details.degradedSites,
      });
    default:
      return t.unknownAlert; // a kind newer than this page
  }
}

export type AlertLink = {
  href: string;
  label: "openBranding" | "openDomains" | "openBackups" | "openLog" | "openCertificates" | "openApp" | "openServers";
};

/** Where the next step of an alert is done, or null when it is done on the server. */
export function alertLink(a: AdminAlertDto): AlertLink | null {
  switch (a.kind) {
    case "certificate_expiring":
    case "certificate_not_issued":
      return { href: `/admin/sites/${a.details.siteId}/domains`, label: "openDomains" };
    case "branding_domain_unavailable":
      return { href: `/admin/branding?orgId=${encodeURIComponent(a.details.organizationId)}&tab=domain`, label: "openBranding" };
    case "panel_certificate_expiring":
      return { href: "/admin/logs?source=ingress_proxy", label: "openLog" };
    case "manual_certificate_expiring":
      return { href: "/admin/certificates?filter=expiring", label: "openCertificates" };
    case "app_writable_layer_large":
    case "app_stack_down":
    case "app_certificate_expiring":
    case "app_certificate_not_issued":
      return { href: `/admin/apps/${a.details.stackId}`, label: "openApp" };
    case "backup_failed":
    case "panel_backup_failed":
    case "backup_storage_test_failed":
    case "backup_target_space_low":
    case "backup_site_without_target":
    case "panel_backup_without_target":
    case "backup_partial":
    case "restore_undo_incomplete":
    case "restore_stuck":
      return { href: "/admin/backups", label: "openBackups" };
    case "app_backup_failed":
      // The application's own page: its backups are not on the Backups page, which lists the sites'.
      return { href: `/admin/apps/${a.details.stackId}`, label: "openApp" };
    case "site_container_down":
      return { href: `/admin/logs?source=site:${a.details.siteId}`, label: "openLog" };
    case "component_down":
      return (PANEL_CONTAINERS as readonly string[]).includes(a.details.component)
        ? { href: `/admin/logs?source=${a.details.component}`, label: "openLog" }
        : null;
    case "node_failover_triggered":
      return { href: "/admin/hosts", label: "openServers" };
    default:
      return null;
  }
}
