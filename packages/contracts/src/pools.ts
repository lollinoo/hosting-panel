import { z } from "zod";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);
const PoolSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);

export const POOL_ISOLATION_POLICIES = ["dedicated", "shared"] as const;
export const PoolIsolationPolicySchema = z.enum(POOL_ISOLATION_POLICIES);
export type PoolIsolationPolicy = z.infer<typeof PoolIsolationPolicySchema>;

export const NODE_POOL_STATUSES = ["active", "draining", "disabled"] as const;
export const NodePoolStatusSchema = z.enum(NODE_POOL_STATUSES);
export type NodePoolStatus = z.infer<typeof NodePoolStatusSchema>;

export const POOL_ALLOCATION_STATUSES = ["active", "suspended", "released"] as const;
export const PoolAllocationStatusSchema = z.enum(POOL_ALLOCATION_STATUSES);
export type PoolAllocationStatus = z.infer<typeof PoolAllocationStatusSchema>;

export const DISK_QUOTA_BACKENDS = ["xfs-pquota", "zfs-refquota", "none"] as const;
export const DiskQuotaBackendSchema = z.enum(DISK_QUOTA_BACKENDS);
export type DiskQuotaBackend = z.infer<typeof DiskQuotaBackendSchema>;

export const SHARED_READINESS_GATE_KEYS = [
  "diskQuota",
  "cgroupV2",
  "usernsAndHardening",
  "isolatedNetworks",
  "catalogOnlyPolicy",
] as const;
export type SharedReadinessGateKey = (typeof SHARED_READINESS_GATE_KEYS)[number];

export const SharedReadinessGateSchema = z.object({
  passed: z.boolean(),
  detail: z.string().min(1).max(300),
  remediation: z.string().max(300).optional(),
});
export type SharedReadinessGate = z.infer<typeof SharedReadinessGateSchema>;

export const SharedReadinessReportSchema = z.object({
  ready: z.boolean(),
  checkedAt: IsoDateTimeSchema,
  diskQuotaBackend: DiskQuotaBackendSchema,
  gates: z.object({
    diskQuota: SharedReadinessGateSchema,
    cgroupV2: SharedReadinessGateSchema,
    usernsAndHardening: SharedReadinessGateSchema,
    isolatedNetworks: SharedReadinessGateSchema,
    catalogOnlyPolicy: SharedReadinessGateSchema,
  }),
});
export type SharedReadinessReport = z.infer<typeof SharedReadinessReportSchema>;

export const NodePoolDtoSchema = z.object({
  id: EntityIdSchema,
  clusterId: EntityIdSchema,
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(64),
  isolationPolicy: PoolIsolationPolicySchema,
  dedicatedOrganizationId: EntityIdSchema.nullable(),
  allowCustomCompose: z.boolean(),
  status: NodePoolStatusSchema,
  nodeCount: z.number().int().nonnegative().optional(),
  sharedReadyNodeCount: z.number().int().nonnegative().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type NodePoolDto = z.infer<typeof NodePoolDtoSchema>;

export const CreateNodePoolRequestSchema = z
  .object({
    clusterId: EntityIdSchema,
    name: z.string().trim().min(1).max(120),
    slug: PoolSlugSchema,
    isolationPolicy: PoolIsolationPolicySchema,
    dedicatedOrganizationId: EntityIdSchema.nullable().optional(),
    allowCustomCompose: z.boolean().optional(),
  })
  .refine(
    (input) => !(input.isolationPolicy === "shared" && input.allowCustomCompose === true),
    {
      message: "allowCustomCompose cannot be enabled when isolationPolicy is 'shared' (ADR-0052/0053)",
      path: ["allowCustomCompose"],
    },
  );
export type CreateNodePoolRequest = z.infer<typeof CreateNodePoolRequestSchema>;

export const AssignNodeToPoolRequestSchema = z.object({
  hostId: EntityIdSchema,
});
export type AssignNodeToPoolRequest = z.infer<typeof AssignNodeToPoolRequestSchema>;

export const PoolAllocationDtoSchema = z.object({
  id: EntityIdSchema,
  organizationId: EntityIdSchema,
  nodePoolId: EntityIdSchema,
  status: PoolAllocationStatusSchema,
  maxWorkloads: z.number().int().nonnegative(),
  maxReplicas: z.number().int().nonnegative(),
  maxCpuMilli: z.number().int().nonnegative(),
  maxMemoryBytes: z.number().int().nonnegative(),
  maxStorageBytes: z.number().int().nonnegative(),
  usedWorkloads: z.number().int().nonnegative(),
  usedReplicas: z.number().int().nonnegative(),
  usedCpuMilli: z.number().int().nonnegative(),
  usedMemoryBytes: z.number().int().nonnegative(),
  usedStorageBytes: z.number().int().nonnegative(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type PoolAllocationDto = z.infer<typeof PoolAllocationDtoSchema>;

export const CreatePoolAllocationRequestSchema = z.object({
  organizationId: EntityIdSchema,
  maxWorkloads: z.number().int().nonnegative(),
  maxReplicas: z.number().int().nonnegative(),
  maxCpuMilli: z.number().int().nonnegative(),
  maxMemoryBytes: z.number().int().nonnegative(),
  maxStorageBytes: z.number().int().nonnegative(),
});
export type CreatePoolAllocationRequest = z.infer<typeof CreatePoolAllocationRequestSchema>;

export const SchedulePreviewRequestSchema = z.object({
  replicas: z.number().int().min(1).max(32),
  perReplicaCpuMilli: z.number().int().positive(),
  perReplicaMemoryBytes: z.number().int().positive(),
  perReplicaStorageBytes: z.number().int().nonnegative(),
  requireDistinctFaultDomains: z.boolean().optional(),
  requireDistinctNodes: z.boolean().optional(),
});
export type SchedulePreviewRequest = z.infer<typeof SchedulePreviewRequestSchema>;

export const ScheduledReplicaPlacementSchema = z.object({
  replicaIndex: z.number().int().nonnegative(),
  hostId: EntityIdSchema,
  faultDomainId: EntityIdSchema.nullable(),
});
export type ScheduledReplicaPlacement = z.infer<typeof ScheduledReplicaPlacementSchema>;

export const SchedulePreviewResponseSchema = z.object({
  scheduled: z.boolean(),
  placements: z.array(ScheduledReplicaPlacementSchema),
  distinctFaultDomains: z.number().int().nonnegative(),
  distinctNodes: z.number().int().nonnegative(),
  errorCode: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type SchedulePreviewResponse = z.infer<typeof SchedulePreviewResponseSchema>;
