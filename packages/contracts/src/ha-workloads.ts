import { z } from "zod";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);

export const MANAGED_SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
export const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{1,24}$/;

export const HA_TIERS = ["single", "warm-failover", "active-active"] as const;
export const HaTierSchema = z.enum(HA_TIERS);
export type HaTier = z.infer<typeof HaTierSchema>;

export const WARM_FAILOVER_INTERVAL_MINUTES = [5, 15, 30, 60] as const;
export const WarmFailoverIntervalMinutesSchema = z.union([
  z.literal(5),
  z.literal(15),
  z.literal(30),
  z.literal(60),
]);
export type WarmFailoverIntervalMinutes = z.infer<typeof WarmFailoverIntervalMinutesSchema>;

export const MANAGED_SERVICE_KINDS = ["postgres-ha", "mariadb-ha", "s3-ha", "valkey-ha"] as const;
export const ManagedServiceKindSchema = z.enum(MANAGED_SERVICE_KINDS);
export type ManagedServiceKind = z.infer<typeof ManagedServiceKindSchema>;

export const MANAGED_SERVICE_STATUSES = ["provisioning", "ready", "degraded", "stopped"] as const;
export const ManagedServiceStatusSchema = z.enum(MANAGED_SERVICE_STATUSES);
export type ManagedServiceStatus = z.infer<typeof ManagedServiceStatusSchema>;

export const WORKLOAD_REPLICA_ROLES = ["primary", "active", "standby"] as const;
export const WorkloadReplicaRoleSchema = z.enum(WORKLOAD_REPLICA_ROLES);
export type WorkloadReplicaRole = z.infer<typeof WorkloadReplicaRoleSchema>;

export const WORKLOAD_REPLICA_STATUSES = ["provisioning", "running", "degraded", "fenced", "stopped"] as const;
export const WorkloadReplicaStatusSchema = z.enum(WORKLOAD_REPLICA_STATUSES);
export type WorkloadReplicaStatus = z.infer<typeof WorkloadReplicaStatusSchema>;

export const OBSERVER_HOST_STATUSES = ["healthy", "unreachable"] as const;
export const ObserverHostStatusSchema = z.enum(OBSERVER_HOST_STATUSES);
export type ObserverHostStatus = z.infer<typeof ObserverHostStatusSchema>;

/**
 * Public DTO for a Managed Service. Strictly forbids encrypted or plaintext credentials.
 */
export const ManagedServiceDtoSchema = z
  .object({
    id: EntityIdSchema,
    organizationId: EntityIdSchema,
    clusterId: EntityIdSchema,
    nodePoolId: z.string().min(1).max(128).nullable(),
    kind: ManagedServiceKindSchema,
    name: z.string().min(2).max(63),
    haTier: HaTierSchema,
    status: ManagedServiceStatusSchema,
    endpointHost: z.string().min(1).max(253),
    endpointPort: z.number().int().min(1).max(65535),
    fencingEpoch: z.number().int().min(1),
    credentialVersion: z.number().int().min(1),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type ManagedServiceDto = z.infer<typeof ManagedServiceDtoSchema>;

export const CreateManagedServiceRequestSchema = z.object({
  clusterId: EntityIdSchema,
  nodePoolId: z.string().min(1).max(128).optional(),
  kind: ManagedServiceKindSchema,
  name: z
    .string()
    .min(2)
    .max(63)
    .regex(
      MANAGED_SERVICE_NAME_PATTERN,
      "name must be 2..63 lowercase alphanumeric or hyphen characters, starting and ending with alphanumeric",
    ),
  haTier: HaTierSchema.default("warm-failover"),
});
export type CreateManagedServiceRequest = z.infer<typeof CreateManagedServiceRequestSchema>;

/**
 * Public DTO for a Workload binding to a Managed Service. Strictly forbids credentials.
 */
export const WorkloadManagedServiceBindingDtoSchema = z
  .object({
    id: EntityIdSchema,
    stackId: EntityIdSchema,
    managedServiceId: EntityIdSchema,
    managedServiceName: z.string().min(1).max(128),
    managedServiceKind: ManagedServiceKindSchema,
    organizationId: EntityIdSchema,
    envPrefix: z.string().regex(ENV_PREFIX_PATTERN),
    credentialVersion: z.number().int().min(1),
    createdAt: IsoDateTimeSchema,
  })
  .strict();
export type WorkloadManagedServiceBindingDto = z.infer<typeof WorkloadManagedServiceBindingDtoSchema>;

export const BindManagedServiceRequestSchema = z.object({
  managedServiceId: EntityIdSchema,
  envPrefix: z.string().regex(ENV_PREFIX_PATTERN),
});
export type BindManagedServiceRequest = z.infer<typeof BindManagedServiceRequestSchema>;

export const WorkloadReplicaDtoSchema = z.object({
  id: EntityIdSchema,
  stackId: EntityIdSchema,
  organizationId: EntityIdSchema,
  hostId: EntityIdSchema,
  hostname: z.string().min(1).max(253).optional(),
  faultDomainId: z.string().min(1).max(128).nullable().optional(),
  replicaIndex: z.number().int().nonnegative(),
  role: WorkloadReplicaRoleSchema,
  status: WorkloadReplicaStatusSchema,
  fencingEpoch: z.number().int().min(1),
  wireguardIp: z.string().nullable(),
  publishedPort: z.number().int().min(1).max(65535).nullable(),
  leaseExpiresAt: IsoDateTimeSchema.nullable(),
  lastSeenAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type WorkloadReplicaDto = z.infer<typeof WorkloadReplicaDtoSchema>;

export const ConfigureWorkloadHaRequestSchema = z.object({
  haTier: HaTierSchema,
  desiredReplicas: z.number().int().min(1).max(32),
  nodePoolId: z.string().min(1),
  usesLocalPosixStorage: z.boolean().default(false),
  backupTargetId: z.string().min(1).optional(),
  requireDistinctFaultDomains: z.boolean().default(false),
});
export type ConfigureWorkloadHaRequest = z.infer<typeof ConfigureWorkloadHaRequestSchema>;

export const TenantComposeImportRequestSchema = z.object({
  nodePoolId: z.string().min(1),
  name: z.string().trim().min(2).max(63),
  composeYaml: z.string().min(1).max(65536),
});
export type TenantComposeImportRequest = z.infer<typeof TenantComposeImportRequestSchema>;

/**
 * Public metadata DTO for a Tenant backup encryption key. Strictly forbids key material or ciphertext.
 */
export const TenantBackupKeyMetadataDtoSchema = z
  .object({
    organizationId: EntityIdSchema,
    keyVersion: z.number().int().min(1),
    createdAt: IsoDateTimeSchema,
  })
  .strict();
export type TenantBackupKeyMetadataDto = z.infer<typeof TenantBackupKeyMetadataDtoSchema>;

export const RecordObserverReportRequestSchema = z.object({
  targetHostId: EntityIdSchema,
  observerHostId: EntityIdSchema,
  observerFaultDomainId: EntityIdSchema,
  observedStatus: ObserverHostStatusSchema,
});
export type RecordObserverReportRequest = z.infer<typeof RecordObserverReportRequestSchema>;

export const NodeFailoverDecisionDtoSchema = z.object({
  targetHostId: EntityIdSchema,
  confirmedOffline: z.boolean(),
  distinctObserverFaultDomains: z.number().int().nonnegative(),
  graceWindowElapsed: z.boolean(),
  fencedWorkloads: z.number().int().nonnegative(),
  rotatedManagedServices: z.number().int().nonnegative(),
  promotedReplicas: z.array(WorkloadReplicaDtoSchema),
  reason: z.string(),
});
export type NodeFailoverDecisionDto = z.infer<typeof NodeFailoverDecisionDtoSchema>;
