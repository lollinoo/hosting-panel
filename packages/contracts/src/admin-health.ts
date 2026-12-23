import { z } from "zod";
import { CERT_PROBLEMS } from "./site-domains.js";
import { OPERATION_KINDS } from "./operations.js";
import { CERTIFICATE_ALERT_TIERS } from "./tls-certificates.js";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
// ipc-schemas.ts imports this file, so the target id and backup problem shapes are repeated here
// instead of imported (ESM cycle); a contracts test pins them against BACKUP_TARGET_ID_PATTERN and BACKUP_PROBLEMS.
const BackupTargetIdSchema = z.string().regex(/^bkt_[0-9a-f]{32}$/);
const BackupProblemNameSchema = z.string().regex(/^[a-z][a-z_]{0,63}$/);

export const PANEL_CONTAINERS = ["ingress_proxy", "shared_database", "phpmyadmin", "sftp", "mail_relay"] as const;
export type PanelContainer = (typeof PANEL_CONTAINERS)[number];
export const HOST_DISK_PATHS = ["panel_data", "docker_data", "database_data", "root"] as const;
export type HostDiskPath = (typeof HOST_DISK_PATHS)[number];

/** Rows of host_agent_heartbeats; only HOST_DAEMON_COMPONENTS are ever listed by listHostAgentHeartbeats. */
export const HEARTBEAT_ROW_COMPONENTS = ["docker_executor", "host_agent", "panel_containers", "panel_certificate"] as const;
export type HeartbeatRowComponent = (typeof HEARTBEAT_ROW_COMPONENTS)[number];

export const PANEL_COMPONENTS = ["api", "web", "database", "executor", "host_agent", "docker_engine", ...PANEL_CONTAINERS] as const;
export type PanelComponent = (typeof PANEL_COMPONENTS)[number];
export const HEALTH_STATES = ["ok", "degraded", "down", "not_in_use", "unknown"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];
export const HEALTH_REASONS = ["not_reporting", "runtime_disabled", "engine_unreachable", "stopped", "restarting", "missing"] as const;
export type HealthReason = (typeof HEALTH_REASONS)[number];
export const SITE_CONTAINER_STATES = ["running", "stopped", "degraded", "missing", "unknown"] as const;
export const SITE_DRIFT_REASONS = ["out_of_band_modified", "status_mismatch", "revision_mismatch"] as const;

export const HEALTH_STALE_AFTER_MS = 5 * 60_000;
export const SITE_CONTAINER_DOWN_GRACE_MS = 5 * 60_000;
// A rise of the restart count counts as restarting this long: above Docker's longest restart wait (1 min) plus one look.
export const SITE_RESTART_QUIET_MS = 2 * 60_000;
export const DISK_HIGH_PERCENT = 90;
// The writable layer of a container of an application (issue #47): the Engine cannot bound it, so it is measured and alerted.
// Whole bytes: a measure above the first is a warning, above the second critical.
export const APP_WRITABLE_WARN_BYTES = 2 * 1024 ** 3;
export const APP_WRITABLE_CRITICAL_BYTES = 8 * 1024 ** 3;
export const RESTART_REASON_MAX_LENGTH = 500;
// R201 1.3: PostgreSQL refuses U+0000 in the audit row, and trim() keeps it.
export const RestartInputSchema = z
  .object({ reason: z.string().trim().min(1).max(RESTART_REASON_MAX_LENGTH).refine((r) => !r.includes("\u0000"), "The reason cannot hold a NUL character.") })
  .strict();
export type RestartInput = z.infer<typeof RestartInputSchema>;
export const PanelContainerSchema = z.enum(PANEL_CONTAINERS);
export const HOST_SERVICES = ["api", "web", "executor", "host_agent"] as const;
export const HostServiceSchema = z.enum(HOST_SERVICES);
export type HostService = z.infer<typeof HostServiceSchema>;
export const HostServiceStatusDtoSchema = z.object({
  service: HostServiceSchema,
  active: z.boolean(),
  activeState: z.string().min(1).max(32),
  since: IsoDateTimeSchema.nullable(),
  restarts: z.number().int().nonnegative(),
}).strict();

const DigitsSchema = z.string().regex(/^\d+$/);

export const AdminHealthDtoSchema = z.object({
  generatedAt: IsoDateTimeSchema,
  components: z.array(z.object({
    component: z.enum(PANEL_COMPONENTS),
    state: z.enum(HEALTH_STATES),
    reason: z.enum(HEALTH_REASONS).nullable(),
    observedAt: IsoDateTimeSchema.nullable(),
  }).strict()).length(PANEL_COMPONENTS.length),
  siteContainers: z.array(z.object({
    siteId: z.string(),
    siteName: z.string(),
    organizationName: z.string().nullable(),
    desired: z.enum(["running", "stopped"]),
    observed: z.enum(SITE_CONTAINER_STATES),
    driftReason: z.enum(SITE_DRIFT_REASONS).nullable(),
    restartCount: z.number().int().nonnegative().nullable(),
    observedAt: IsoDateTimeSchema.nullable(),
    stale: z.boolean(),
  }).strict()),
  disks: z.array(z.object({
    paths: z.array(z.enum(HOST_DISK_PATHS)).min(1),
    usedBytes: DigitsSchema,
    totalBytes: DigitsSchema,
    usedPercent: z.number().int().min(0).max(100),
    observedAt: IsoDateTimeSchema,
  }).strict()),
  hostServices: z.array(HostServiceStatusDtoSchema).length(HOST_SERVICES.length).nullable(),
}).strict();
export type AdminHealthDto = z.infer<typeof AdminHealthDtoSchema>;

export const ALERT_KINDS = [
  "disk_high", "certificate_expiring", "certificate_not_issued", "panel_certificate_expiring",
  "manual_certificate_expiring", "backup_failed", "panel_backup_failed", "backup_storage_test_failed", "backup_target_space_low",
  "backup_site_without_target", "panel_backup_without_target", "backup_partial", "component_down",
  "site_container_down", "restore_undo_incomplete", "restore_stuck", "operation_unknown", "operation_stuck", "app_backup_failed",
  "app_writable_layer_large", "app_stack_down", "app_certificate_expiring", "app_certificate_not_issued",
  "node_failover_triggered",
  "branding_domain_unavailable",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export const ALERT_SEVERITIES = ["warning", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
export const ALERT_SEVERITY: Readonly<Record<AlertKind, AlertSeverity>> = {
  disk_high: "critical", component_down: "critical", site_container_down: "critical", restore_undo_incomplete: "critical",
  certificate_expiring: "warning", certificate_not_issued: "warning", panel_certificate_expiring: "warning",
  // Default only: the emitter overrides it per tier (critical at 7 days and once expired).
  manual_certificate_expiring: "warning",
  backup_failed: "warning", panel_backup_failed: "warning", backup_storage_test_failed: "warning",
  backup_target_space_low: "warning", backup_site_without_target: "warning", panel_backup_without_target: "warning", backup_partial: "warning",
  restore_stuck: "warning", operation_unknown: "warning", operation_stuck: "warning", app_backup_failed: "warning",
  // Default only: the emitter overrides it per tier (critical above APP_WRITABLE_CRITICAL_BYTES).
  app_writable_layer_large: "warning",
  app_stack_down: "critical", app_certificate_expiring: "warning", app_certificate_not_issued: "warning",
  node_failover_triggered: "critical",
  branding_domain_unavailable: "warning",
};

const base = { severity: z.enum(ALERT_SEVERITIES), subject: z.string().min(1), since: IsoDateTimeSchema.nullable() };
const alert = <K extends AlertKind, D extends z.ZodRawShape>(kind: K, details: D) =>
  z.object({ ...base, kind: z.literal(kind), details: z.object(details).strict() }).strict();
const site = { siteId: z.string(), siteName: z.string() };
const app = { stackId: z.string(), stackName: z.string() };
const op = { operationId: z.string(), kind: z.enum(OPERATION_KINDS), siteId: z.string().nullable(), siteName: z.string().nullable() };

export const AdminAlertDtoSchema = z.discriminatedUnion("kind", [
  alert("disk_high", { paths: z.array(z.enum(HOST_DISK_PATHS)).min(1), usedPercent: z.number().int().min(0).max(100) }),
  alert("certificate_expiring", { ...site, hostname: z.string(), expiresAt: IsoDateTimeSchema.nullable(), problem: z.enum(CERT_PROBLEMS).nullable() }),
  alert("certificate_not_issued", { ...site, hostname: z.string(), problem: z.enum(CERT_PROBLEMS).nullable() }),
  alert("panel_certificate_expiring", { hostname: z.string(), expiresAt: IsoDateTimeSchema }),
  alert("branding_domain_unavailable", { hostname: z.string(), organizationId: z.string() }),
  alert("manual_certificate_expiring", {
    siteId: z.string().nullable(),
    siteName: z.string().nullable(),
    certificateId: z.string(),
    certificateName: z.string(),
    notAfter: IsoDateTimeSchema,
    tier: z.enum(CERTIFICATE_ALERT_TIERS),
  }),
  alert("backup_failed", { ...site, failedAt: IsoDateTimeSchema }),
  alert("panel_backup_failed", { failedAt: IsoDateTimeSchema }),
  alert("backup_storage_test_failed", {
    testedAt: IsoDateTimeSchema,
    targetId: BackupTargetIdSchema,
    targetKind: z.enum(["s3", "local", "cloud"]),
    problem: BackupProblemNameSchema.nullable(),
  }),
  alert("backup_target_space_low", {
    targetId: BackupTargetIdSchema,
    targetKind: z.enum(["local", "cloud"]),
    availableBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    testedAt: IsoDateTimeSchema,
  }),
  alert("backup_site_without_target", { ...site }),
  alert("panel_backup_without_target", {}),
  alert("backup_partial", { ...site, backupId: z.string(), at: IsoDateTimeSchema }),
  alert("component_down", { component: z.enum(PANEL_COMPONENTS), state: z.enum(["down", "degraded"]), reason: z.enum(HEALTH_REASONS).nullable() }),
  alert("site_container_down", { ...site, observed: z.enum(SITE_CONTAINER_STATES) }),
  alert("restore_undo_incomplete", { ...site, backupId: z.string(), failedAt: IsoDateTimeSchema.nullable() }),
  alert("restore_stuck", { operationId: z.string(), siteId: z.string().nullable(), siteName: z.string().nullable(), startedAt: IsoDateTimeSchema }),
  alert("operation_unknown", op),
  alert("operation_stuck", op),
  // The newest nightly backup of an application whose switch is on failed (`failed`) or reached only some of its destinations (`partial`), or its night was skipped for lack of room (`no_space`) or because none of the destinations chosen for it can be used (`no_destination`).
  alert("app_backup_failed", {
    stackId: z.string(),
    stackName: z.string(),
    organizationName: z.string().nullable(),
    at: IsoDateTimeSchema,
    reason: z.enum(["failed", "partial", "no_space", "no_destination"]),
  }),
  alert("app_writable_layer_large", {
    stackId: z.string(),
    stackName: z.string(),
    componentKey: z.string(),
    writableBytes: z.number().int().nonnegative(),
    observedAt: IsoDateTimeSchema,
  }),
  // The status the application shows (`failed`, `degraded`) for longer than a site's grace, or `stopped` when the panel left it so.
  alert("app_stack_down", { ...app, organizationName: z.string().nullable(), status: z.enum(["failed", "degraded", "stopped"]) }),
  // The same rule as a site's addresses, read from the addresses of an application.
  alert("app_certificate_expiring", { ...app, hostname: z.string(), expiresAt: IsoDateTimeSchema.nullable(), problem: z.enum(CERT_PROBLEMS).nullable() }),
  alert("app_certificate_not_issued", { ...app, hostname: z.string(), problem: z.enum(CERT_PROBLEMS).nullable() }),
  alert("node_failover_triggered", {
    host: z.string().min(1),
    name: z.string().min(1),
    queuedFailovers: z.number().int().min(0),
    degradedSites: z.number().int().min(0),
  }),
]);
export type AdminAlertDto = z.infer<typeof AdminAlertDtoSchema>;
