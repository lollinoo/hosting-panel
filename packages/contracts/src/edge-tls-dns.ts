import { z } from "zod";
import { DnsProviderSchema } from "./dns-provider.js";

const EntityIdSchema = z.string().min(1).max(128);
const IsoDateTimeSchema = z.string().datetime();

/** Strict RFC 1123/3696 multi-label hostname pattern (no wildcards, underscores, schemes, ports, or IPv4 literals). */
export const STRICT_RFC_HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

export const DNS_FAILOVER_MODES = ["managed-multi-a", "static-single-a"] as const;
export const DnsFailoverModeSchema = z.enum(DNS_FAILOVER_MODES);
export type DnsFailoverMode = z.infer<typeof DnsFailoverModeSchema>;

export const DNS_FAILOVER_HEALTH_STATUSES = ["healthy", "degraded", "down", "unknown"] as const;
export const DnsFailoverHealthStatusSchema = z.enum(DNS_FAILOVER_HEALTH_STATUSES);
export type DnsFailoverHealthStatus = z.infer<typeof DnsFailoverHealthStatusSchema>;

export const EDGE_SLA_LEVELS = ["full-cross-provider-ha", "worker-failover-only"] as const;
export const EdgeSlaLevelSchema = z.enum(EDGE_SLA_LEVELS);
export type EdgeSlaLevel = z.infer<typeof EdgeSlaLevelSchema>;

export const TLS_CERTIFICATE_SOURCES = ["manual", "acme"] as const;
export const TlsCertificateSourceSchema = z.enum(TLS_CERTIFICATE_SOURCES);
export type TlsCertificateSource = z.infer<typeof TlsCertificateSourceSchema>;

export const ACME_CHALLENGE_KINDS = ["http-01", "dns-01"] as const;
export const AcmeChallengeKindSchema = z.enum(ACME_CHALLENGE_KINDS);
export type AcmeChallengeKind = z.infer<typeof AcmeChallengeKindSchema>;

export const LIVE_DNS_FAILOVER_PROVIDERS = ["cloudflare", "hetzner", "ovh"] as const;
export const LiveDnsFailoverProviderSchema = z.enum(LIVE_DNS_FAILOVER_PROVIDERS);
export type LiveDnsFailoverProvider = z.infer<typeof LiveDnsFailoverProviderSchema>;

export const EDGE_DNS_ADAPTER_MODES = ["live", "custom", "unconfigured", "unsupported-provider"] as const;
export const EdgeDnsAdapterModeSchema = z.enum(EDGE_DNS_ADAPTER_MODES);
export type EdgeDnsAdapterMode = z.infer<typeof EdgeDnsAdapterModeSchema>;

export const EDGE_DNS_AUTO_SYNC_OUTCOMES = ["synced", "skipped-all-down", "error"] as const;
export const EdgeDnsAutoSyncOutcomeSchema = z.enum(EDGE_DNS_AUTO_SYNC_OUTCOMES);
export type EdgeDnsAutoSyncOutcome = z.infer<typeof EdgeDnsAutoSyncOutcomeSchema>;

export const EDGE_DNS_VERIFY_STATUSES = [
  "connected",
  "custom",
  "unconfigured",
  "unsupported-provider",
  "error",
] as const;
export const EdgeDnsVerifyStatusSchema = z.enum(EDGE_DNS_VERIFY_STATUSES);
export type EdgeDnsVerifyStatus = z.infer<typeof EdgeDnsVerifyStatusSchema>;

export const EdgeTlsNodeStatusDtoSchema = z.object({
  hostId: EntityIdSchema,
  hostname: z.string().min(1).max(253),
  faultDomainId: z.string().nullable(),
  desiredGeneration: z.number().int().nonnegative(),
  confirmedGeneration: z.number().int().nonnegative(),
  converged: z.boolean(),
  lastError: z.string().nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type EdgeTlsNodeStatusDto = z.infer<typeof EdgeTlsNodeStatusDtoSchema>;

export const EdgeTlsFleetStatusDtoSchema = z.object({
  desiredGeneration: z.number().int().nonnegative(),
  totalEdges: z.number().int().nonnegative(),
  convergedEdges: z.number().int().nonnegative(),
  allConverged: z.boolean(),
  edges: z.array(EdgeTlsNodeStatusDtoSchema),
});
export type EdgeTlsFleetStatusDto = z.infer<typeof EdgeTlsFleetStatusDtoSchema>;

export const RequestAcmeCertificateInputSchema = z.object({
  organizationId: EntityIdSchema,
  domains: z.array(z.string().min(1).max(253)).min(1).max(10),
  challengeKind: AcmeChallengeKindSchema.default("http-01"),
  siteId: EntityIdSchema.optional(),
  name: z.string().min(1).max(120).optional(),
});
export type RequestAcmeCertificateInput = z.infer<typeof RequestAcmeCertificateInputSchema>;

export const AcmeIssueResultDtoSchema = z.object({
  certificateId: EntityIdSchema,
  versionId: EntityIdSchema,
  domains: z.array(z.string().min(1).max(253)),
  source: z.literal("acme"),
  notAfter: IsoDateTimeSchema,
  edgeSyncTriggered: z.boolean(),
});
export type AcmeIssueResultDto = z.infer<typeof AcmeIssueResultDtoSchema>;

export const DnsFailoverRecordDtoSchema = z.object({
  id: EntityIdSchema,
  clusterId: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostname: z.string().min(1).max(253),
  mode: DnsFailoverModeSchema,
  ttlSeconds: z.number().int().min(10).max(3600),
  targetEdgeHostIds: z.array(z.string()),
  activeIps: z.array(z.string()),
  healthStatus: DnsFailoverHealthStatusSchema,
  healthyEdgeCount: z.number().int().nonnegative(),
  distinctFaultDomains: z.number().int().nonnegative(),
  slaLevel: EdgeSlaLevelSchema,
  slaNotice: z.string(),
  lastSyncedAt: IsoDateTimeSchema.nullable(),
  lastError: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type DnsFailoverRecordDto = z.infer<typeof DnsFailoverRecordDtoSchema>;

export const UpsertDnsFailoverRecordRequestSchema = z.object({
  clusterId: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostname: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(STRICT_RFC_HOSTNAME_REGEX, "hostname must be a valid RFC hostname"),
  mode: DnsFailoverModeSchema,
  ttlSeconds: z.number().int().min(10).max(3600).default(30),
  targetEdgeHostIds: z.array(z.string().min(1)).max(16).optional(),
});
export type UpsertDnsFailoverRecordRequest = z.infer<typeof UpsertDnsFailoverRecordRequestSchema>;

export const EdgeUpstreamBackendSchema = z.object({
  hostId: EntityIdSchema,
  wireguardIp: z.string().ipv4(),
  port: z.number().int().min(1).max(65535),
  weight: z.number().int().min(1).max(100).optional(),
});
export type EdgeUpstreamBackend = z.infer<typeof EdgeUpstreamBackendSchema>;

export const EdgeDnsAutoSyncEventDtoSchema = z.object({
  timestamp: IsoDateTimeSchema,
  recordId: EntityIdSchema,
  hostname: z.string().min(1).max(253),
  outcome: EdgeDnsAutoSyncOutcomeSchema,
  previousIps: z.array(z.string()),
  activeIps: z.array(z.string()),
  error: z.string().nullable(),
});
export type EdgeDnsAutoSyncEventDto = z.infer<typeof EdgeDnsAutoSyncEventDtoSchema>;

export const EdgeDnsFailoverStatusDtoSchema = z.object({
  adapterMode: EdgeDnsAdapterModeSchema,
  provider: DnsProviderSchema.nullable(),
  supportedProviders: z.array(LiveDnsFailoverProviderSchema),
  liveSyncReady: z.boolean(),
  autoSyncEnabled: z.boolean(),
  intervalMs: z.number().int().positive().nullable(),
  lastReconcileAt: IsoDateTimeSchema.nullable(),
  lastAutoSyncAt: IsoDateTimeSchema.nullable(),
  lastAutoSyncError: z.string().nullable(),
  recentEvents: z.array(EdgeDnsAutoSyncEventDtoSchema).max(20),
});
export type EdgeDnsFailoverStatusDto = z.infer<typeof EdgeDnsFailoverStatusDtoSchema>;

export const EdgeDnsVerifyDiffDtoSchema = z.object({
  toCreate: z.array(z.string()),
  toUpdate: z.array(z.string()),
  toDelete: z.array(z.string()),
  unchanged: z.array(z.string()),
});
export type EdgeDnsVerifyDiffDto = z.infer<typeof EdgeDnsVerifyDiffDtoSchema>;

export const EdgeDnsVerifyResultDtoSchema = z.object({
  recordId: EntityIdSchema,
  hostname: z.string().min(1).max(253),
  adapterMode: EdgeDnsAdapterModeSchema,
  status: EdgeDnsVerifyStatusSchema,
  provider: DnsProviderSchema.nullable(),
  verified: z.boolean(),
  inSync: z.boolean(),
  zoneName: z.string().nullable(),
  ttlSeconds: z.number().int().min(10).max(3600),
  plannedActiveIps: z.array(z.string()),
  remoteIps: z.array(z.string()),
  diff: EdgeDnsVerifyDiffDtoSchema,
  error: z.string().nullable(),
});
export type EdgeDnsVerifyResultDto = z.infer<typeof EdgeDnsVerifyResultDtoSchema>;
