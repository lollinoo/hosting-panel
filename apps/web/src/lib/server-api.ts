import { cache } from "react";
import { redirect } from "next/navigation";
import { DeletedAppStackBackupDtoSchema, TLS_INVENTORY_FILTERS } from "@hosting-panel/contracts";
import { getServerSession } from "./server-session";
import { fetchUpstream, type UpstreamResponse } from "./upstream";
import type { SessionData } from "./session";
import { FIREWALL_BFF_TIMEOUT_MS } from "./admin-firewall";
import type { AuditFilters } from "./admin-address";
import { isValidPathSegment } from "./bff-guard";
import type {
  HostDto,
  HostAllocationDto,
  ServiceTemplateDto,
  AuditEventDto,
  OrganizationDetailDto,
  MemberDto,
  SiteSummaryDto,
  SiteDetailDto,
  SiteDomainsDto,
  OperationDto,
  OperationKind,
  MeDto,
  AdminUserDto,
  AdminSiteDto,
  AdminSitesListDto,
  SiteAvailabilityDto,
  EncryptedSecretMetadataDto,
  HostTelemetryDto,
  HostDaemonHeartbeatDto,
  RuntimeBackend,
  MailRelaySettingsDto,
  NotificationSettingsDto,
  DnsProviderSettingsDto,
  BackupSettingsDto,
  AdminSiteBackupStatusDto,
  AdminHealthDto,
  AdminAlertDto,
  FirewallDto,
  UpdatesDto,
  OsPackagesDto,
  TlsCertificateDto,
  AdminTlsInventoryItemDto,
  TlsCertificateAlertDto,
  TlsInventoryFilter,
  BackupTargetsDto,
  BackupPolicyDto,
  RegistryLoginsDto,
  SiteBackupPolicyDto,
  AdminSiteTemplatesListDto,
  AdminSiteTemplateDetailDto,
  AdminSiteTemplateVersionDto,
  CustomerSiteTypesDto,
  AdminAppTemplateSummaryDto,
  AdminAppTemplateDetailDto,
  AdminAppTemplateVersionDto,
  AdminAppTemplateUsageDto,
  AdminAppStackDto,
  AdminAppStackBackupsDto,
  AppStackBackupTargetsDto,
  AdminBrandingDto,
  OwnerBrandingEditorDto,
  AdminAppStacksDto,
  CustomerAppTemplatesDto,
  CustomerAppTemplateDto,
  AppStackSummaryDto,
  AppStackDetailDto,
  AppStackDeploymentDto,
  AppStackDomainDto,
  AppStackBackupScheduleDto,
  AppStackBackupsDto,
  DeletedAppStackBackupDto,
  AppStackLinksDto,
  AppStackTasksDto,
  ClusterDto,
  FaultDomainDto,
  NodeEnrollmentDto,
  NodePoolDto,
  EdgeTlsFleetStatusDto,
  DnsFailoverRecordDto,
  EdgeDnsFailoverStatusDto,
  HaTier,
  ManagedServiceDto,
  WorkloadManagedServiceBindingDto,
  WorkloadReplicaDto,
} from "@hosting-panel/contracts";

export interface HostTelemetryOverviewDto {
  hostId: string;
  runtimeBackend: RuntimeBackend;
  telemetry: HostTelemetryDto | null;
  daemons: HostDaemonHeartbeatDto[];
}

export type UpstreamOutcome = "ok" | "expired" | "notFound" | "error";

/** 401 = the API session is dead (revoked/expired); 404 = really missing; anything else = a failure to report. */
export function classifyUpstream(res: { ok: boolean; status: number }): UpstreamOutcome {
  if (res.ok) return "ok";
  if (res.status === 401) return "expired";
  return res.status === 404 ? "notFound" : "error";
}

export type ServerResult<T> =
  | { ok: true; data: T; page?: { nextCursor: string | null; hasMore: boolean } }
  | { ok: false; outcome: "notFound" | "error"; status?: number; code?: string };

/**
 * GET for server components. A dead API session never renders misleading empty UI:
 * it goes through /api/session/expired, which clears the cookie and lands on /login.
 */
export async function serverGet<T>(
  path: string,
  opts?: { timeoutMs?: number },
): Promise<ServerResult<T>> {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const upstreamOpts =
    opts?.timeoutMs !== undefined
      ? { accessToken: session.accessToken, timeoutMs: opts.timeoutMs }
      : { accessToken: session.accessToken };
  const res = await fetchUpstream<{ data: T; page?: { nextCursor: string | null; hasMore: boolean } }>(path, upstreamOpts);
  return serverResult(session, res);
}

function serverResult<T>(
  session: SessionData,
  res: UpstreamResponse<{ data: T; page?: { nextCursor: string | null; hasMore: boolean } }>,
): ServerResult<T> {
  const outcome = classifyUpstream(res);
  if (outcome === "expired" && session.impersonation) redirect("/admin/users");
  if (outcome === "expired") redirect("/api/session/expired");
  if (outcome === "ok" && res.data?.data !== undefined)
    return { ok: true, data: res.data.data, ...(res.data.page ? { page: res.data.page } : {}) };
  const errObj = res.error as { error?: { code?: unknown } } | null | undefined;
  const code = typeof errObj?.error?.code === "string" ? errObj.error.code : undefined;
  // #8: the API refuses all but the password change until the temporary password is changed.
  if (res.status === 403 && code === "PASSWORD_CHANGE_REQUIRED") redirect("/account/change-password");
  return {
    ok: false,
    outcome: outcome === "notFound" ? "notFound" : "error",
    status: res.status,
    ...(code !== undefined ? { code } : {}),
  };
}

/** The largest page the list routes answer, and the most pages one read follows (10 000 rows). */
const LIST_PAGE_LIMIT = 100;
const LIST_MAX_PAGES = 100;

/**
 * Every row of a cursor-paged list route: asks for the largest page and follows `page.nextCursor` until `hasMore` is
 * false. A page that fails, an empty page after a cursor, a cursor that does not move on, or a list longer than the
 * bound fails the whole read: a partial list is never answered as if it were all of it.
 */
export async function serverGetAllPages<T>(path: string): Promise<ServerResult<T[]>> {
  const rows: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let n = 0; n < LIST_MAX_PAGES; n++) {
    const r = await serverGet<T[]>(`${path}?limit=${LIST_PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!r.ok) return r;
    // A cursor is only handed out when a row follows it: an empty page after one means its row went away between two reads.
    if (!Array.isArray(r.data) || (cursor !== undefined && r.data.length === 0)) break;
    rows.push(...r.data);
    if (!r.page?.hasMore) return { ok: true, data: rows };
    cursor = r.page.nextCursor ?? undefined;
    if (cursor === undefined || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  return { ok: false, outcome: "error" };
}

const orNull = <T>(r: ServerResult<T>): T | null => (r.ok ? r.data : null);
const orEmpty = <T>(r: ServerResult<T[]>): T[] => (r.ok ? r.data : []);

// Public pages also need the latest language, even when the cookie has expired. Only protected pages redirect.
export const readAccount = cache(async () => {
  const session = await getServerSession();
  if (!session) return null;
  const response = await fetchUpstream<{ data: MeDto }>("v1/me", { accessToken: session.accessToken });
  return { session, response };
});

/**
 * null = /v1/me failed for a reason other than a dead session (that one redirects to login). Read once per request: a layout
 * and the page under it both ask, and so does the account page when it mounts the administrator's layout.
 */
export const fetchServerMe = cache(async (): Promise<MeDto | null> => {
  const account = await readAccount();
  if (!account) redirect("/login");
  return orNull(serverResult(account.session, account.response));
});

/** null = the read failed: an empty list is a list that was read and has no server. */
export async function fetchServerHosts(opts?: { fetchAll?: boolean }): Promise<HostDto[] | null> {
  return orNull(
    opts?.fetchAll
      ? await serverGetAllPages<HostDto>("v1/hosts")
      : await serverGet<HostDto[]>("v1/hosts"),
  );
}

/** The result, not null: the host page tells a missing host (404) from a read that failed. */
export async function fetchServerHost(hostId: string): Promise<ServerResult<HostDto>> {
  return serverGet<HostDto>(`v1/hosts/${hostId}`);
}

export async function fetchServerClustersResult(): Promise<ServerResult<ClusterDto[]>> {
  return serverGet<ClusterDto[]>("v1/clusters");
}

export async function fetchServerClusters(): Promise<ClusterDto[] | null> {
  return orNull(await fetchServerClustersResult());
}

export async function fetchServerFaultDomainsResult(): Promise<ServerResult<FaultDomainDto[]>> {
  return serverGet<FaultDomainDto[]>("v1/fault-domains");
}

export async function fetchServerFaultDomains(): Promise<FaultDomainDto[] | null> {
  return orNull(await fetchServerFaultDomainsResult());
}

export async function fetchServerNodeEnrollmentsResult(): Promise<ServerResult<NodeEnrollmentDto[]>> {
  return serverGet<NodeEnrollmentDto[]>("v1/nodes/enrollments");
}

export async function fetchServerNodeEnrollments(): Promise<NodeEnrollmentDto[] | null> {
  return orNull(await fetchServerNodeEnrollmentsResult());
}

export async function fetchServerNodePoolsResult(): Promise<ServerResult<NodePoolDto[]>> {
  return serverGet<NodePoolDto[]>("v1/node-pools");
}

export async function fetchServerNodePools(): Promise<NodePoolDto[]> {
  return orEmpty(await fetchServerNodePoolsResult());
}

/** null = the read failed: an empty list is a list that was read and has no allocation. */
export async function fetchServerHostAllocations(hostId: string): Promise<HostAllocationDto[] | null> {
  return orNull(await serverGet<HostAllocationDto[]>(`v1/hosts/${hostId}/allocations`));
}

export async function fetchServerAllocations(): Promise<HostAllocationDto[]> {
  return orEmpty(await serverGet<HostAllocationDto[]>("v1/allocations"));
}

export async function fetchServerTemplates(): Promise<ServiceTemplateDto[]> {
  return orEmpty(await serverGet<ServiceTemplateDto[]>("v1/service-templates"));
}

export type AuditQuery = AuditFilters & { cursor?: string };

/** One page of 50 audit events; the envelope's page carries the next cursor. */
export async function fetchServerAudit(query: AuditQuery = {}): Promise<ServerResult<AuditEventDto[]>> {
  const qs = new URLSearchParams({ limit: "50" });
  for (const [k, v] of Object.entries(query)) if (v) qs.set(k, v);
  return serverGet<AuditEventDto[]>(`v1/admin/audit?${qs}`);
}

/** null = the health snapshot could not be loaded. */
export async function fetchServerAdminHealth(): Promise<AdminHealthDto | null> {
  return orNull(await serverGet<AdminHealthDto>("v1/admin/health"));
}

/** null = the alerts could not be loaded (not "no alerts"). */
export async function fetchServerAdminAlerts(): Promise<AdminAlertDto[] | null> {
  return orNull(await serverGet<AdminAlertDto[]>("v1/admin/alerts"));
}

export async function fetchServerAdminFirewall(): Promise<FirewallDto | null> { return orNull(await serverGet<FirewallDto>("v1/admin/firewall", { timeoutMs: FIREWALL_BFF_TIMEOUT_MS })); }
export async function fetchServerAdminUpdates(): Promise<UpdatesDto | null> { return orNull(await serverGet<UpdatesDto>("v1/admin/updates")); }
export async function fetchServerAdminOsPackages(): Promise<OsPackagesDto | null> { return orNull(await serverGet<OsPackagesDto>("v1/admin/os-packages")); }

export async function fetchServerOrg(orgId: string): Promise<OrganizationDetailDto | null> {
  return orNull(await serverGet<OrganizationDetailDto>(`v1/organizations/${orgId}`));
}

/** Every site the caller may read. null = the list could not be loaded (not "no sites"). */
export async function fetchServerOrgSites(orgId: string): Promise<SiteSummaryDto[] | null> {
  return orNull(await serverGetAllPages<SiteSummaryDto>(`v1/organizations/${orgId}/sites`));
}

export async function fetchServerOrgSite(orgId: string, siteId: string): Promise<ServerResult<SiteDetailDto>> {
  return serverGet<SiteDetailDto>(`v1/organizations/${orgId}/sites/${siteId}`);
}

export async function fetchServerOrgMembers(orgId: string): Promise<MemberDto[]> {
  return orEmpty(await serverGet<MemberDto[]>(`v1/organizations/${orgId}/members`));
}

/** What to read of the operations: only these resources and kinds (none given = all), the newest `limit` of them. */
export interface OperationsFilter {
  resourceIds?: readonly string[];
  kinds?: readonly OperationKind[];
  limit?: number;
}

/** null = the operations could not be loaded (not "nothing happened"). */
export async function fetchServerOrgOperations(orgId: string, filter: OperationsFilter = {}): Promise<OperationDto[] | null> {
  const query = new URLSearchParams();
  for (const id of filter.resourceIds ?? []) query.append("resourceId", id);
  for (const kind of filter.kinds ?? []) query.append("kind", kind);
  if (filter.limit !== undefined) query.set("limit", String(filter.limit));
  const suffix = query.size > 0 ? `?${query}` : "";
  return orNull(await serverGet<OperationDto[]>(`v1/organizations/${orgId}/operations${suffix}`));
}

export async function fetchServerOrgSecrets(
  orgId: string,
  siteId?: string
): Promise<EncryptedSecretMetadataDto[]> {
  const query = siteId ? `?siteId=${encodeURIComponent(siteId)}` : "";
  return orEmpty(await serverGet<EncryptedSecretMetadataDto[]>(`v1/organizations/${orgId}/secrets${query}`));
}

export async function fetchServerHostTelemetry(hostId: string): Promise<HostTelemetryOverviewDto | null> {
  return orNull(await serverGet<HostTelemetryOverviewDto>(`v1/hosts/${hostId}/telemetry`));
}

export const fetchPendingChangeCount = cache(async () => {
  const count = orNull(await serverGet<{ count: number }>("v1/admin/change-requests/count"));
  return count?.count;
});

/** null = the read failed: an empty list is a list that was read and has no user. */
export async function fetchServerAdminUsers(): Promise<AdminUserDto[] | null> {
  return orNull(await serverGet<AdminUserDto[]>("v1/admin/users"));
}

export async function fetchServerAdminSites(): Promise<AdminSitesListDto | null> {
  return orNull(await serverGet<AdminSitesListDto>("v1/admin/sites"));
}

/** Single site for the administrator (including hosting server placement metadata); null when missing or unreadable. */
export async function fetchServerAdminSite(siteId: string): Promise<AdminSiteDto | null> {
  if (!isValidPathSegment(siteId)) return null;
  return orNull(await serverGet<AdminSiteDto>(`v1/admin/sites/${encodeURIComponent(siteId)}`));
}

/** Site HA tier, warm-failover settings, and eligible move targets for the administrator. */
export async function fetchServerAdminSiteAvailability(siteId: string): Promise<ServerResult<SiteAvailabilityDto>> {
  if (!isValidPathSegment(siteId)) return { ok: false, outcome: "notFound" };
  return serverGet<SiteAvailabilityDto>(`v1/admin/sites/${encodeURIComponent(siteId)}/availability`, {
    timeoutMs: 20_000,
  });
}

/** The result, not null: the site's domains page tells a missing site (404) from a read that failed. */
export async function fetchServerAdminSiteDomainsResult(siteId: string): Promise<ServerResult<SiteDomainsDto>> {
  return serverGet<SiteDomainsDto>(`v1/admin/sites/${siteId}/domains`);
}

export async function fetchServerAdminSiteDomains(siteId: string): Promise<SiteDomainsDto | null> {
  return orNull(await fetchServerAdminSiteDomainsResult(siteId));
}

export async function fetchServerSiteDomains(orgId: string, siteId: string): Promise<SiteDomainsDto | null> {
  return orNull(await serverGet<SiteDomainsDto>(`v1/organizations/${orgId}/managed-sites/${siteId}/domains`));
}

export async function fetchServerAdminMailRelay(): Promise<MailRelaySettingsDto | null> {
  return orNull(await serverGet<MailRelaySettingsDto>("v1/admin/mail-relay"));
}

/** The administrator's view of the stored branding, for the Branding page: null when it cannot be read. */
export async function fetchServerAdminBranding(): Promise<AdminBrandingDto | null> {
  return orNull(await serverGet<AdminBrandingDto>("v1/admin/branding"));
}

export const fetchServerOwnerBranding = cache(async (orgId: string): Promise<ServerResult<OwnerBrandingEditorDto>> => {
  if (!isValidPathSegment(orgId)) return { ok: false, outcome: "notFound" };
  return serverGet<OwnerBrandingEditorDto>(`v1/organizations/${orgId}/branding/editor`);
});

export async function fetchServerAdminNotifications(): Promise<NotificationSettingsDto | null> {
  return orNull(await serverGet<NotificationSettingsDto>("v1/admin/notifications"));
}

/** The whole result: a customer without the permission gets 403, and the page says so instead of an error. */
export async function fetchServerOrgNotifications(orgId: string): Promise<ServerResult<NotificationSettingsDto>> {
  if (!isValidPathSegment(orgId)) return { ok: false, outcome: "notFound" };
  return serverGet<NotificationSettingsDto>(`v1/organizations/${orgId}/notifications`);
}

export async function fetchServerAdminDnsProvider(): Promise<DnsProviderSettingsDto | null> {
  return orNull(await serverGet<DnsProviderSettingsDto>("v1/admin/dns-provider"));
}

/** Loads the administrator's backup destination and schedule settings, or null on request failure. */
export async function fetchServerAdminBackups(): Promise<BackupSettingsDto | null> {
  return orNull(await serverGet<BackupSettingsDto>("v1/admin/backups", { timeoutMs: 20_000 }));
}

/** Loads per-site backup status rows for the administrator table, or null on request failure. */
export async function fetchServerAdminBackupSites(): Promise<AdminSiteBackupStatusDto[] | null> {
  return orNull(await serverGet<AdminSiteBackupStatusDto[]>("v1/admin/backups/sites", { timeoutMs: 20_000 }));
}

/** The site's imported certificates (customer console); null = the list could not be loaded. */
export async function fetchServerSiteTlsCertificates(orgId: string, siteId: string): Promise<TlsCertificateDto[] | null> {
  return orNull(await serverGet<TlsCertificateDto[]>(`v1/organizations/${orgId}/managed-sites/${siteId}/tls-certificates`));
}

export async function fetchServerAdminSiteTlsCertificates(siteId: string): Promise<TlsCertificateDto[] | null> {
  return orNull(await serverGet<TlsCertificateDto[]>(`v1/admin/sites/${siteId}/tls-certificates`));
}

/** The administrator's inventory; only the whitelisted `filter` and a bounded `q` are sent upstream. */
export async function fetchServerAdminTlsCertificates(
  query: { filter: TlsInventoryFilter; q: string },
): Promise<AdminTlsInventoryItemDto[] | null> {
  const qs = new URLSearchParams();
  if (TLS_INVENTORY_FILTERS.includes(query.filter)) qs.set("filter", query.filter);
  const q = query.q.trim().slice(0, 253);
  if (q) qs.set("q", q);
  const suffix = qs.size > 0 ? `?${qs}` : "";
  return orNull(await serverGet<AdminTlsInventoryItemDto[]>(`v1/admin/tls-certificates${suffix}`));
}

export async function fetchServerAdminTlsAlerts(): Promise<TlsCertificateAlertDto[] | null> {
  return orNull(await serverGet<TlsCertificateAlertDto[]>("v1/admin/tls-certificates/alerts"));
}

/** Fleet-wide Edge TLS generation convergence snapshot. */
export async function fetchServerEdgeTlsStatusResult(): Promise<ServerResult<EdgeTlsFleetStatusDto>> {
  return serverGet<EdgeTlsFleetStatusDto>("v1/edge/tls-status");
}

/** Two-Tier Edge DNS failover records configured in the control plane. */
export async function fetchServerDnsFailoverRecordsResult(): Promise<ServerResult<DnsFailoverRecordDto[]>> {
  return serverGet<DnsFailoverRecordDto[]>("v1/edge/dns-failover");
}

/** Live DNS failover adapter mode, reconciler schedule, and recent auto-sync events. */
export async function fetchServerDnsFailoverStatusResult(): Promise<ServerResult<EdgeDnsFailoverStatusDto>> {
  return serverGet<EdgeDnsFailoverStatusDto>("v1/edge/dns-failover/status");
}

/** The administrator's backup destinations; null = could not be loaded. */
export async function fetchServerAdminBackupTargets(): Promise<BackupTargetsDto | null> {
  return orNull(await serverGet<BackupTargetsDto>("v1/admin/backup-targets", { timeoutMs: 20_000 }));
}

/** The administrator's registry logins (host, username, "token set"); null = could not be loaded. */
export async function fetchServerAdminRegistryLogins(): Promise<RegistryLoginsDto | null> {
  return orNull(await serverGet<RegistryLoginsDto>("v1/admin/registry-logins", { timeoutMs: 20_000 }));
}

export async function fetchServerAdminBackupPolicy(scope: "default" | "panel"): Promise<BackupPolicyDto | null> {
  return orNull(await serverGet<BackupPolicyDto>(`v1/admin/backup-policies/${scope}`));
}

/** The site's destination choice; 403/404 → null (the chooser stays hidden). */
export async function fetchServerSiteBackupPolicy(orgId: string, siteId: string): Promise<SiteBackupPolicyDto | null> {
  return orNull(await serverGet<SiteBackupPolicyDto>(`v1/organizations/${orgId}/managed-sites/${siteId}/backup-policy`));
}

/** The administrator's site templates (with the module facts); null = could not be loaded. */
export async function fetchServerAdminSiteTemplates(): Promise<AdminSiteTemplatesListDto | null> {
  return orNull(await serverGet<AdminSiteTemplatesListDto>("v1/admin/site-templates", { timeoutMs: 20_000 }));
}

/** notFound stays distinguishable: the page renders notFound(). */
export async function fetchServerAdminSiteTemplate(templateId: string): Promise<ServerResult<AdminSiteTemplateDetailDto>> {
  return serverGet<AdminSiteTemplateDetailDto>(`v1/admin/site-templates/${encodeURIComponent(templateId)}`);
}

export async function fetchServerAdminSiteTemplateVersion(
  templateId: string,
  versionId: string,
): Promise<AdminSiteTemplateVersionDto | null> {
  return orNull(
    await serverGet<AdminSiteTemplateVersionDto>(
      `v1/admin/site-templates/${encodeURIComponent(templateId)}/versions/${encodeURIComponent(versionId)}`,
    ),
  );
}

/** null = could not be loaded: the page behaves as today (no chooser, legacy body). */
export async function fetchServerCustomerSiteTypes(orgId: string): Promise<CustomerSiteTypesDto | null> {
  return orNull(await serverGet<CustomerSiteTypesDto>(`v1/organizations/${orgId}/site-types`));
}

export async function fetchServerAdminSiteTypesCatalog(): Promise<CustomerSiteTypesDto | null> {
  return orNull(await serverGet<CustomerSiteTypesDto>("v1/admin/site-templates/catalog"));
}

// Application templates and stacks: results keep notFound and the flag-off code (NOT_SUPPORTED) apart.
const enc = encodeURIComponent;
/** An id that is not one path segment (`..`, `a/b`) is never put in a path: it reads as not found. */
const NOT_ONE_SEGMENT = { ok: false, outcome: "notFound" } as const;
const segments = (...ids: string[]) => ids.every(isValidPathSegment);

export async function fetchServerAdminAppTemplates(): Promise<ServerResult<AdminAppTemplateSummaryDto[]>> {
  return serverGet<AdminAppTemplateSummaryDto[]>("v1/admin/app-templates", { timeoutMs: 20_000 });
}

export async function fetchServerAdminAppTemplatesCatalog(): Promise<ServerResult<CustomerAppTemplatesDto>> {
  return serverGet<CustomerAppTemplatesDto>("v1/admin/app-templates/catalog");
}

export async function fetchServerAdminAppTemplateCatalogEntry(templateId: string): Promise<ServerResult<CustomerAppTemplateDto>> {
  if (!segments(templateId)) return NOT_ONE_SEGMENT;
  return serverGet<CustomerAppTemplateDto>(`v1/admin/app-templates/catalog/${enc(templateId)}`);
}

export async function fetchServerAdminAppTemplate(templateId: string): Promise<ServerResult<AdminAppTemplateDetailDto>> {
  if (!segments(templateId)) return NOT_ONE_SEGMENT;
  return serverGet<AdminAppTemplateDetailDto>(`v1/admin/app-templates/${enc(templateId)}`, { timeoutMs: 20_000 });
}

export async function fetchServerAdminAppTemplateVersion(
  templateId: string,
  versionId: string,
): Promise<ServerResult<AdminAppTemplateVersionDto>> {
  if (!segments(templateId, versionId)) return NOT_ONE_SEGMENT;
  return serverGet<AdminAppTemplateVersionDto>(
    `v1/admin/app-templates/${enc(templateId)}/versions/${enc(versionId)}`,
    { timeoutMs: 20_000 },
  );
}

export async function fetchServerAdminAppTemplateUsage(templateId: string): Promise<ServerResult<AdminAppTemplateUsageDto>> {
  if (!segments(templateId)) return NOT_ONE_SEGMENT;
  return serverGet<AdminAppTemplateUsageDto>(`v1/admin/app-templates/${enc(templateId)}/usage`);
}

/** The administrator's list of applications; `olderSettings` keeps those that run with settings of an earlier release of the panel. */
export async function fetchServerAdminAppStacks(options: { olderSettings?: boolean } = {}): Promise<ServerResult<AdminAppStacksDto>> {
  return serverGet<AdminAppStacksDto>(options.olderSettings === true ? "v1/admin/app-stacks?olderSettings=true" : "v1/admin/app-stacks");
}

/** One customer's application for the server administrator (ADR-0041): who it belongs to and its components. */
export async function fetchServerAdminAppStack(stackId: string): Promise<ServerResult<AdminAppStackDto>> {
  if (!segments(stackId)) return NOT_ONE_SEGMENT;
  return serverGet<AdminAppStackDto>(`v1/admin/app-stacks/${enc(stackId)}`);
}

/** The good backups of one customer's application and what their archives are doing (#61); null = could not be loaded. */
export async function fetchServerAdminAppStackBackups(stackId: string): Promise<AdminAppStackBackupsDto | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AdminAppStackBackupsDto>(`v1/admin/app-stacks/${enc(stackId)}/backups`));
}

/** The destinations chosen for one application (ADR-0038 K14), ids only; `targetIds` null = the default destinations. null = could not be loaded. */
export async function fetchServerAdminAppStackBackupTargets(stackId: string): Promise<AppStackBackupTargetsDto | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AppStackBackupTargetsDto>(`v1/admin/app-stacks/${enc(stackId)}/backup-targets`));
}

export async function fetchServerOrgAppTemplates(orgId: string): Promise<ServerResult<CustomerAppTemplatesDto>> {
  return serverGet<CustomerAppTemplatesDto>(`v1/organizations/${enc(orgId)}/app-templates`);
}

export async function fetchServerOrgAppTemplate(orgId: string, templateId: string): Promise<ServerResult<CustomerAppTemplateDto>> {
  if (!segments(templateId)) return NOT_ONE_SEGMENT;
  return serverGet<CustomerAppTemplateDto>(`v1/organizations/${enc(orgId)}/app-templates/${enc(templateId)}`);
}

/** Only the active customer's restorable copies are offered in the application catalogue. */
export async function fetchServerDeletedAppStackBackups(orgId: string): Promise<ServerResult<DeletedAppStackBackupDto[]>> {
  const result = await serverGet<unknown>(`v1/organizations/${enc(orgId)}/app-stacks/deleted-backups`);
  if (!result.ok) return result;
  const parsed = DeletedAppStackBackupDtoSchema.array().safeParse(result.data);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, outcome: "error" };
}

export async function fetchServerOrgAppStacks(orgId: string): Promise<ServerResult<AppStackSummaryDto[]>> {
  return serverGetAllPages<AppStackSummaryDto>(`v1/organizations/${enc(orgId)}/app-stacks`);
}

export async function fetchServerOrgAppStack(orgId: string, stackId: string): Promise<ServerResult<AppStackDetailDto>> {
  if (!segments(stackId)) return NOT_ONE_SEGMENT;
  return serverGet<AppStackDetailDto>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}`);
}

/** The newest 20 entries; null = could not be loaded. */
export async function fetchServerOrgAppStackDeployments(orgId: string, stackId: string): Promise<AppStackDeploymentDto[] | null> {
  if (!segments(stackId)) return null;
  return orNull(
    await serverGet<AppStackDeploymentDto[]>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/deployments?limit=20`),
  );
}

export async function fetchServerOrgAppStackDomains(orgId: string, stackId: string): Promise<AppStackDomainDto[] | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AppStackDomainDto[]>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/domains`));
}

/** The backups and why a new one cannot be made; null = could not be loaded. */
export async function fetchServerOrgAppStackBackups(orgId: string, stackId: string): Promise<AppStackBackupsDto | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AppStackBackupsDto>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/backups`));
}

/** Whether the application is saved every night and the last night that skipped it; null = could not be loaded. */
export async function fetchServerOrgAppStackBackupSchedule(orgId: string, stackId: string): Promise<AppStackBackupScheduleDto | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AppStackBackupScheduleDto>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/backup-schedule`));
}

/** The databases an application uses, or the applications that use a database. */
export async function fetchServerOrgAppStackLinks(orgId: string, stackId: string): Promise<AppStackLinksDto | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AppStackLinksDto>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/links`));
}

/** The tasks of the installed version and whether a run can be asked now (ADR-0042); null when the read failed. */
export async function fetchServerOrgAppStackTasks(orgId: string, stackId: string): Promise<AppStackTasksDto | null> {
  if (!segments(stackId)) return null;
  return orNull(await serverGet<AppStackTasksDto>(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/tasks`));
}

export interface AppStackReplicasData {
  replicas: WorkloadReplicaDto[];
  haTier?: HaTier;
  desiredReplicas?: number;
  fencingEpoch?: number;
  nodePoolId?: string | null;
}

/** Tenant Managed Services for an organization; preserves error outcomes for <LoadError>. */
export async function fetchServerOrgManagedServicesResult(orgId: string): Promise<ServerResult<ManagedServiceDto[]>> {
  if (!segments(orgId)) return NOT_ONE_SEGMENT;
  return serverGet<ManagedServiceDto[]>(`v1/organizations/${enc(orgId)}/managed-services`);
}

/** Workload replicas and optional HA state for an application stack; accepts array or structured payload. */
export async function fetchServerOrgAppStackReplicasResult(
  orgId: string,
  stackId: string,
): Promise<ServerResult<AppStackReplicasData>> {
  if (!segments(orgId, stackId)) return NOT_ONE_SEGMENT;
  const r = await serverGet<
    | WorkloadReplicaDto[]
    | {
        replicas?: WorkloadReplicaDto[];
        haTier?: HaTier;
        desiredReplicas?: number;
        fencingEpoch?: number;
        nodePoolId?: string | null;
      }
  >(`v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/replicas`);
  if (!r.ok) return r;
  if (Array.isArray(r.data)) {
    return { ok: true, data: { replicas: r.data } };
  }
  const replicas = Array.isArray(r.data?.replicas) ? r.data.replicas : [];
  return {
    ok: true,
    data: {
      replicas,
      ...(r.data?.haTier !== undefined ? { haTier: r.data.haTier } : {}),
      ...(r.data?.desiredReplicas !== undefined ? { desiredReplicas: r.data.desiredReplicas } : {}),
      ...(r.data?.fencingEpoch !== undefined ? { fencingEpoch: r.data.fencingEpoch } : {}),
      ...(r.data?.nodePoolId !== undefined ? { nodePoolId: r.data.nodePoolId } : {}),
    },
  };
}

/** Managed Service bindings attached to an application stack; preserves error outcomes for <LoadError>. */
export async function fetchServerOrgAppStackManagedServicesResult(
  orgId: string,
  stackId: string,
): Promise<ServerResult<WorkloadManagedServiceBindingDto[]>> {
  if (!segments(orgId, stackId)) return NOT_ONE_SEGMENT;
  return serverGet<WorkloadManagedServiceBindingDto[]>(
    `v1/organizations/${enc(orgId)}/app-stacks/${enc(stackId)}/managed-services`,
  );
}
