import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  CreateNodePoolRequestSchema,
  PLATFORM_OPS_ORG_ID,
  SHARED_READINESS_GATE_KEYS,
  SharedReadinessReportSchema,
  type ErrorCode,
  type NodePoolStatus,
  type PoolAllocationStatus,
  type PoolIsolationPolicy,
  type SharedReadinessGateKey,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  evaluateNodePoolAdmission,
  type SchedulerCandidateNode,
} from "@hosting-panel/policy-engine";
import type { DatabaseExecutor } from "./client.js";
import {
  DEFAULT_CLUSTER_ID,
  ensureDefaultClusterAndFaultDomain,
  findClusterById,
} from "./nodes-repository.js";
import {
  hostAgentHeartbeats,
  hostAllocations,
  hosts,
  nodePools,
  organizations,
  poolAllocations,
  quotaReservations,
  resourceQuotas,
} from "./schema.js";

export const DEFAULT_NODE_POOL_ID = "pool_default";

function generatePrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function createRepoError(message: string, code: ErrorCode): Error {
  const err = new Error(message);
  (err as unknown as { code: ErrorCode }).code = code;
  return err;
}

function extractPgUniqueConstraintText(err: unknown): string | null {
  const top = err as {
    code?: string;
    constraint?: string;
    message?: string;
    cause?: unknown;
  } | null;
  const cause = (top?.cause ?? null) as {
    code?: string;
    constraint?: string;
    message?: string;
  } | null;

  const pgCode = cause?.code ?? top?.code ?? "";
  const combined = [
    top?.constraint ?? "",
    cause?.constraint ?? "",
    top?.message ?? "",
    cause?.message ?? "",
  ].join(" ");

  if (pgCode === "23505" || /duplicate key value violates unique constraint/i.test(combined)) {
    return combined;
  }
  return null;
}

export interface NodePoolRecord {
  readonly id: string;
  readonly clusterId: string;
  readonly name: string;
  readonly slug: string;
  readonly isolationPolicy: PoolIsolationPolicy;
  readonly dedicatedOrganizationId: string | null;
  readonly allowCustomCompose: boolean;
  readonly status: NodePoolStatus;
  readonly nodeCount: number;
  readonly sharedReadyNodeCount: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PoolAllocationRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly nodePoolId: string;
  readonly status: PoolAllocationStatus;
  readonly maxWorkloads: number;
  readonly maxReplicas: number;
  readonly maxCpuMilli: number;
  readonly maxMemoryBytes: number;
  readonly maxStorageBytes: number;
  readonly usedWorkloads: number;
  readonly usedReplicas: number;
  readonly usedCpuMilli: number;
  readonly usedMemoryBytes: number;
  readonly usedStorageBytes: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function isSnapshotSharedReady(snapshot: SharedReadinessReport | null | undefined): boolean {
  if (!snapshot || snapshot.ready !== true) {
    return false;
  }
  return SHARED_READINESS_GATE_KEYS.every((key) => snapshot.gates?.[key]?.passed === true);
}

function mapNodePool(
  row: typeof nodePools.$inferSelect,
  counts: { readonly nodeCount: number; readonly sharedReadyNodeCount: number },
): NodePoolRecord {
  return {
    id: row.id,
    clusterId: row.clusterId,
    name: row.name,
    slug: row.slug,
    isolationPolicy: row.isolationPolicy,
    dedicatedOrganizationId: row.dedicatedOrganizationId,
    allowCustomCompose: row.allowCustomCompose,
    status: row.status,
    nodeCount: counts.nodeCount,
    sharedReadyNodeCount: counts.sharedReadyNodeCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapPoolAllocation(row: typeof poolAllocations.$inferSelect): PoolAllocationRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    nodePoolId: row.nodePoolId,
    status: row.status,
    maxWorkloads: Number(row.maxWorkloads),
    maxReplicas: Number(row.maxReplicas),
    maxCpuMilli: Number(row.maxCpuMilli),
    maxMemoryBytes: Number(row.maxMemoryBytes),
    maxStorageBytes: Number(row.maxStorageBytes),
    usedWorkloads: Number(row.usedWorkloads),
    usedReplicas: Number(row.usedReplicas),
    usedCpuMilli: Number(row.usedCpuMilli),
    usedMemoryBytes: Number(row.usedMemoryBytes),
    usedStorageBytes: Number(row.usedStorageBytes),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function computePoolNodeCounts(
  db: DatabaseExecutor,
  poolIds: readonly string[],
): Promise<Map<string, { nodeCount: number; sharedReadyNodeCount: number }>> {
  const counts = new Map<string, { nodeCount: number; sharedReadyNodeCount: number }>();
  if (poolIds.length === 0) {
    return counts;
  }

  const rows = await db
    .select({
      nodePoolId: hosts.nodePoolId,
      status: hosts.status,
      enrollmentStatus: hosts.enrollmentStatus,
      sharedReadinessSnapshot: hosts.sharedReadinessSnapshot,
    })
    .from(hosts)
    .where(inArray(hosts.nodePoolId, [...poolIds]));

  for (const row of rows) {
    if (!row.nodePoolId) {
      continue;
    }
    let entry = counts.get(row.nodePoolId);
    if (!entry) {
      entry = { nodeCount: 0, sharedReadyNodeCount: 0 };
      counts.set(row.nodePoolId, entry);
    }
    entry.nodeCount += 1;
    if (
      row.status === "ready" &&
      row.enrollmentStatus === "enrolled" &&
      isSnapshotSharedReady(row.sharedReadinessSnapshot)
    ) {
      entry.sharedReadyNodeCount += 1;
    }
  }

  return counts;
}

export async function ensureDefaultNodePool(db: DatabaseExecutor): Promise<NodePoolRecord> {
  await ensureDefaultClusterAndFaultDomain(db);
  await db
    .insert(nodePools)
    .values({
      id: DEFAULT_NODE_POOL_ID,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Default Dedicated Pool",
      slug: "default",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: null,
      allowCustomCompose: false,
      status: "active",
    })
    .onConflictDoNothing();

  const pool = await findNodePoolById(db, DEFAULT_NODE_POOL_ID);
  if (!pool) {
    throw createRepoError("Failed to ensure default node pool", "INTERNAL_ERROR");
  }
  return pool;
}

export async function listNodePools(
  db: DatabaseExecutor,
  clusterId?: string,
): Promise<NodePoolRecord[]> {
  const rows = await db
    .select()
    .from(nodePools)
    .where(clusterId ? eq(nodePools.clusterId, clusterId) : undefined)
    .orderBy(asc(nodePools.createdAt), asc(nodePools.id));

  if (rows.length === 0) {
    return [];
  }

  const counts = await computePoolNodeCounts(
    db,
    rows.map((row) => row.id),
  );

  return rows.map((row) =>
    mapNodePool(row, counts.get(row.id) ?? { nodeCount: 0, sharedReadyNodeCount: 0 }),
  );
}

export async function findNodePoolById(
  db: DatabaseExecutor,
  id: string,
): Promise<NodePoolRecord | null> {
  const [row] = await db.select().from(nodePools).where(eq(nodePools.id, id)).limit(1);
  if (!row) {
    return null;
  }
  const counts = await computePoolNodeCounts(db, [row.id]);
  return mapNodePool(row, counts.get(row.id) ?? { nodeCount: 0, sharedReadyNodeCount: 0 });
}

export interface CreateNodePoolInput {
  readonly id?: string;
  readonly clusterId: string;
  readonly name: string;
  readonly slug: string;
  readonly isolationPolicy: PoolIsolationPolicy;
  readonly dedicatedOrganizationId?: string | null;
  readonly allowCustomCompose?: boolean;
  readonly status?: NodePoolStatus;
}

export async function createNodePool(
  db: DatabaseExecutor,
  input: CreateNodePoolInput,
): Promise<NodePoolRecord> {
  const parsed = CreateNodePoolRequestSchema.safeParse({
    clusterId: input.clusterId,
    name: input.name,
    slug: input.slug,
    isolationPolicy: input.isolationPolicy,
    dedicatedOrganizationId: input.dedicatedOrganizationId,
    allowCustomCompose: input.allowCustomCompose,
  });

  if (!parsed.success) {
    throw createRepoError(
      parsed.error.issues[0]?.message ?? "Invalid node pool input",
      "VALIDATION_ERROR",
    );
  }

  if (parsed.data.isolationPolicy === "shared" && parsed.data.dedicatedOrganizationId) {
    throw createRepoError(
      "Shared node pools cannot be pinned to a dedicated organization",
      "VALIDATION_ERROR",
    );
  }

  const cluster = await findClusterById(db, parsed.data.clusterId);
  if (!cluster) {
    throw createRepoError(`Cluster '${parsed.data.clusterId}' not found`, "NOT_FOUND");
  }

  const dedicatedOrgId = parsed.data.dedicatedOrganizationId ?? null;
  if (dedicatedOrgId !== null) {
    const [org] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, dedicatedOrgId), isNull(organizations.deletedAt)))
      .limit(1);
    if (!org) {
      throw createRepoError(`Organization '${dedicatedOrgId}' not found`, "NOT_FOUND");
    }
  }

  const now = new Date();
  const id = input.id ?? generatePrefixedId("pool");
  try {
    const [inserted] = await db
      .insert(nodePools)
      .values({
        id,
        clusterId: parsed.data.clusterId,
        name: parsed.data.name,
        slug: parsed.data.slug,
        isolationPolicy: parsed.data.isolationPolicy,
        dedicatedOrganizationId: dedicatedOrgId,
        allowCustomCompose: parsed.data.allowCustomCompose ?? false,
        status: input.status ?? "active",
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return mapNodePool(inserted!, { nodeCount: 0, sharedReadyNodeCount: 0 });
  } catch (err) {
    if (extractPgUniqueConstraintText(err) !== null) {
      throw createRepoError(
        `Node pool slug '${parsed.data.slug}' already exists in cluster '${parsed.data.clusterId}'`,
        "ALREADY_EXISTS",
      );
    }
    throw err;
  }
}

export interface AssignHostToNodePoolInput {
  readonly hostId: string;
  readonly nodePoolId: string;
}

export async function assignHostToNodePool(
  db: DatabaseExecutor,
  input: AssignHostToNodePoolInput,
): Promise<typeof hosts.$inferSelect> {
  return db.transaction(async (tx) => {
    const [pool] = await tx
      .select()
      .from(nodePools)
      .where(eq(nodePools.id, input.nodePoolId))
      .limit(1)
      .for("update");
    if (!pool) {
      throw createRepoError(`Node pool '${input.nodePoolId}' not found`, "NOT_FOUND");
    }

    const [host] = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, input.hostId))
      .limit(1)
      .for("update");
    if (!host) {
      throw createRepoError(`Host '${input.hostId}' not found`, "NOT_FOUND");
    }

    if (host.clusterId && host.clusterId !== pool.clusterId) {
      throw createRepoError(
        `Host '${host.id}' belongs to cluster '${host.clusterId}' and cannot join pool '${pool.id}' in cluster '${pool.clusterId}'`,
        "VALIDATION_ERROR",
      );
    }

    let existingHostDedicatedOrgId: string | null = null;
    let existingPoolDedicatedOrgId: string | null = null;
    if (pool.isolationPolicy === "dedicated") {
      const activeAllocations = await tx
        .select({ organizationId: hostAllocations.organizationId })
        .from(hostAllocations)
        .where(
          and(
            eq(hostAllocations.hostId, host.id),
            inArray(hostAllocations.status, ["pending", "active", "suspended"]),
          ),
        );

      const customerOrgIds = [
        ...new Set(
          activeAllocations
            .map((row) => row.organizationId)
            .filter((orgId) => orgId !== PLATFORM_OPS_ORG_ID),
        ),
      ];

      if (customerOrgIds.length > 1) {
        throw createRepoError(
          `Host '${host.id}' has multiple tenant allocations and cannot join a dedicated node pool`,
          "DEDICATED_HOST_OCCUPIED",
        );
      }
      existingHostDedicatedOrgId = customerOrgIds[0] ?? null;

      const activePoolAllocations = await tx
        .select({ organizationId: poolAllocations.organizationId })
        .from(poolAllocations)
        .where(
          and(
            eq(poolAllocations.nodePoolId, pool.id),
            inArray(poolAllocations.status, ["active", "suspended"]),
          ),
        );

      const otherPoolHosts = await tx
        .select({ id: hosts.id })
        .from(hosts)
        .where(eq(hosts.nodePoolId, pool.id));
      const otherPoolHostIds = otherPoolHosts
        .map((row) => row.id)
        .filter((id) => id !== host.id);

      const otherHostAllocations =
        otherPoolHostIds.length > 0
          ? await tx
              .select({ organizationId: hostAllocations.organizationId })
              .from(hostAllocations)
              .where(
                and(
                  inArray(hostAllocations.hostId, otherPoolHostIds),
                  inArray(hostAllocations.status, ["pending", "active", "suspended"]),
                ),
              )
          : [];

      const poolCustomerOrgIds = [
        ...new Set(
          [...activePoolAllocations, ...otherHostAllocations]
            .map((row) => row.organizationId)
            .filter((orgId) => orgId !== PLATFORM_OPS_ORG_ID),
        ),
      ];
      if (poolCustomerOrgIds.length > 1) {
        throw createRepoError(
          `Dedicated node pool '${pool.id}' is occupied by multiple organizations`,
          "DEDICATED_HOST_OCCUPIED",
        );
      }
      existingPoolDedicatedOrgId = poolCustomerOrgIds[0] ?? null;
    }

    const admission = evaluateNodePoolAdmission({
      pool: {
        id: pool.id,
        isolationPolicy: pool.isolationPolicy,
        dedicatedOrganizationId: pool.dedicatedOrganizationId,
        status: pool.status,
      },
      host: {
        id: host.id,
        status: host.status,
        enrollmentStatus: host.enrollmentStatus,
      },
      sharedReadiness: host.sharedReadinessSnapshot ?? null,
      existingPoolDedicatedOrgId,
      organizationId: existingHostDedicatedOrgId,
    });

    if (!admission.allowed) {
      const err = createRepoError(admission.reason, admission.errorCode ?? "HOST_POLICY_DENIED");
      if (admission.failedGates) {
        (err as unknown as { failedGates?: readonly SharedReadinessGateKey[] }).failedGates =
          admission.failedGates;
      }
      throw err;
    }

    const now = new Date();
    const [updated] = await tx
      .update(hosts)
      .set({
        nodePoolId: pool.id,
        updatedAt: now,
      })
      .where(eq(hosts.id, host.id))
      .returning();

    return updated!;
  });
}

export interface UpdateHostSharedReadinessInput {
  readonly hostId: string;
  readonly snapshot: SharedReadinessReport;
  readonly checkedAt?: Date | string;
}

export async function updateHostSharedReadiness(
  db: DatabaseExecutor,
  input: UpdateHostSharedReadinessInput,
): Promise<typeof hosts.$inferSelect> {
  const parsed = SharedReadinessReportSchema.safeParse(input.snapshot);
  if (!parsed.success) {
    throw createRepoError(
      parsed.error.issues[0]?.message ?? "Invalid shared-readiness snapshot",
      "VALIDATION_ERROR",
    );
  }

  const checkedAt =
    input.checkedAt instanceof Date
      ? input.checkedAt
      : input.checkedAt
        ? new Date(input.checkedAt)
        : new Date(parsed.data.checkedAt);
  if (Number.isNaN(checkedAt.getTime())) {
    throw createRepoError("Invalid shared-readiness checkedAt timestamp", "VALIDATION_ERROR");
  }

  const now = new Date();
  const [updated] = await db
    .update(hosts)
    .set({
      sharedReadinessSnapshot: parsed.data,
      sharedReadinessCheckedAt: checkedAt,
      updatedAt: now,
    })
    .where(eq(hosts.id, input.hostId))
    .returning();

  if (!updated) {
    throw createRepoError(`Host '${input.hostId}' not found`, "NOT_FOUND");
  }
  return updated;
}

export interface ListPoolAllocationsFilter {
  readonly nodePoolId?: string;
  readonly organizationId?: string;
}

export async function listPoolAllocations(
  db: DatabaseExecutor,
  filter: ListPoolAllocationsFilter = {},
): Promise<PoolAllocationRecord[]> {
  const conditions = [];
  if (filter.nodePoolId) {
    conditions.push(eq(poolAllocations.nodePoolId, filter.nodePoolId));
  }
  if (filter.organizationId) {
    conditions.push(eq(poolAllocations.organizationId, filter.organizationId));
  }

  const rows = await db
    .select()
    .from(poolAllocations)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(poolAllocations.createdAt), asc(poolAllocations.id));

  return rows.map(mapPoolAllocation);
}

export async function findPoolAllocation(
  db: DatabaseExecutor,
  organizationId: string,
  nodePoolId: string,
): Promise<PoolAllocationRecord | null> {
  const [row] = await db
    .select()
    .from(poolAllocations)
    .where(
      and(
        eq(poolAllocations.organizationId, organizationId),
        eq(poolAllocations.nodePoolId, nodePoolId),
      ),
    )
    .limit(1);

  return row ? mapPoolAllocation(row) : null;
}

export interface CreatePoolAllocationInput {
  readonly id?: string;
  readonly organizationId: string;
  readonly nodePoolId: string;
  readonly status?: PoolAllocationStatus;
  readonly maxWorkloads: number;
  readonly maxReplicas: number;
  readonly maxCpuMilli: number;
  readonly maxMemoryBytes: number;
  readonly maxStorageBytes: number;
  readonly usedWorkloads?: number;
  readonly usedReplicas?: number;
  readonly usedCpuMilli?: number;
  readonly usedMemoryBytes?: number;
  readonly usedStorageBytes?: number;
}

function isNonNegativeInt(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

export async function createPoolAllocation(
  db: DatabaseExecutor,
  input: CreatePoolAllocationInput,
): Promise<PoolAllocationRecord> {
  const usedWorkloads = input.usedWorkloads ?? 0;
  const usedReplicas = input.usedReplicas ?? 0;
  const usedCpuMilli = input.usedCpuMilli ?? 0;
  const usedMemoryBytes = input.usedMemoryBytes ?? 0;
  const usedStorageBytes = input.usedStorageBytes ?? 0;

  if (
    !isNonNegativeInt(input.maxWorkloads) ||
    !isNonNegativeInt(input.maxReplicas) ||
    !isNonNegativeInt(input.maxCpuMilli) ||
    !isNonNegativeInt(input.maxMemoryBytes) ||
    !isNonNegativeInt(input.maxStorageBytes) ||
    !isNonNegativeInt(usedWorkloads) ||
    !isNonNegativeInt(usedReplicas) ||
    !isNonNegativeInt(usedCpuMilli) ||
    !isNonNegativeInt(usedMemoryBytes) ||
    !isNonNegativeInt(usedStorageBytes)
  ) {
    throw createRepoError("Pool allocation quota bounds must be non-negative integers", "VALIDATION_ERROR");
  }

  const [org] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
    .limit(1);
  if (!org) {
    throw createRepoError(`Organization '${input.organizationId}' not found`, "NOT_FOUND");
  }

  const [pool] = await db
    .select()
    .from(nodePools)
    .where(eq(nodePools.id, input.nodePoolId))
    .limit(1);
  if (!pool) {
    throw createRepoError(`Node pool '${input.nodePoolId}' not found`, "NOT_FOUND");
  }

  if (pool.status !== "active") {
    throw createRepoError(
      `Cannot create allocation on node pool '${pool.id}' with status '${pool.status}'`,
      "HOST_POLICY_DENIED",
    );
  }

  if (
    pool.isolationPolicy === "dedicated" &&
    pool.dedicatedOrganizationId &&
    pool.dedicatedOrganizationId !== input.organizationId &&
    input.organizationId !== PLATFORM_OPS_ORG_ID
  ) {
    throw createRepoError(
      `Dedicated node pool '${pool.id}' is already assigned to organization '${pool.dedicatedOrganizationId}'`,
      "DEDICATED_HOST_OCCUPIED",
    );
  }

  const now = new Date();
  const id = input.id ?? generatePrefixedId("pal");
  try {
    const [inserted] = await db
      .insert(poolAllocations)
      .values({
        id,
        organizationId: input.organizationId,
        nodePoolId: input.nodePoolId,
        status: input.status ?? "active",
        maxWorkloads: input.maxWorkloads,
        maxReplicas: input.maxReplicas,
        maxCpuMilli: input.maxCpuMilli,
        maxMemoryBytes: input.maxMemoryBytes,
        maxStorageBytes: input.maxStorageBytes,
        usedWorkloads,
        usedReplicas,
        usedCpuMilli,
        usedMemoryBytes,
        usedStorageBytes,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return mapPoolAllocation(inserted!);
  } catch (err) {
    if (extractPgUniqueConstraintText(err) !== null) {
      throw createRepoError(
        `Pool allocation already exists for organization '${input.organizationId}' in pool '${input.nodePoolId}'`,
        "ALREADY_EXISTS",
      );
    }
    throw err;
  }
}

function parseNonNegativeBigInt(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value >= 0n ? value : 0n;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? BigInt(Math.trunc(value)) : 0n;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return 0n;
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export async function listPoolCandidateNodes(
  db: DatabaseExecutor,
  nodePoolId: string,
): Promise<SchedulerCandidateNode[]> {
  const poolHosts = await db
    .select()
    .from(hosts)
    .where(eq(hosts.nodePoolId, nodePoolId))
    .orderBy(asc(hosts.id));

  if (poolHosts.length === 0) {
    return [];
  }

  const hostIds = poolHosts.map((h) => h.id);
  const reservedCpuByHost = new Map<string, number>();
  const reservedMemByHost = new Map<string, bigint>();
  const reservedStorageByHost = new Map<string, bigint>();

  const quotaRows = await db
    .select({
      hostId: hostAllocations.hostId,
      quotaId: resourceQuotas.id,
      usedCpuMilli: resourceQuotas.usedCpuMilli,
      usedMemoryBytes: resourceQuotas.usedMemoryBytes,
      usedStorageBytes: resourceQuotas.usedStorageBytes,
    })
    .from(hostAllocations)
    .innerJoin(resourceQuotas, eq(resourceQuotas.hostAllocationId, hostAllocations.id))
    .where(
      and(
        inArray(hostAllocations.hostId, hostIds),
        inArray(hostAllocations.status, ["pending", "active", "suspended"]),
      ),
    );

  const quotaToHost = new Map<string, string>();
  const quotaIds: string[] = [];
  for (const row of quotaRows) {
    quotaToHost.set(row.quotaId, row.hostId);
    quotaIds.push(row.quotaId);
    reservedCpuByHost.set(
      row.hostId,
      (reservedCpuByHost.get(row.hostId) ?? 0) + Math.max(0, row.usedCpuMilli),
    );
    reservedMemByHost.set(
      row.hostId,
      (reservedMemByHost.get(row.hostId) ?? 0n) + parseNonNegativeBigInt(row.usedMemoryBytes),
    );
    reservedStorageByHost.set(
      row.hostId,
      (reservedStorageByHost.get(row.hostId) ?? 0n) + parseNonNegativeBigInt(row.usedStorageBytes),
    );
  }

  if (quotaIds.length > 0) {
    const now = new Date();
    const pendingResRows = await db
      .select({
        resourceQuotaId: quotaReservations.resourceQuotaId,
        cpuMilli: quotaReservations.cpuMilli,
        memoryBytes: quotaReservations.memoryBytes,
        storageBytes: quotaReservations.storageBytes,
      })
      .from(quotaReservations)
      .where(
        and(
          inArray(quotaReservations.resourceQuotaId, quotaIds),
          eq(quotaReservations.status, "pending"),
          gt(quotaReservations.expiresAt, now),
        ),
      );

    for (const res of pendingResRows) {
      const hostId = quotaToHost.get(res.resourceQuotaId);
      if (!hostId) {
        continue;
      }
      reservedCpuByHost.set(
        hostId,
        (reservedCpuByHost.get(hostId) ?? 0) + Math.max(0, res.cpuMilli),
      );
      reservedMemByHost.set(
        hostId,
        (reservedMemByHost.get(hostId) ?? 0n) + parseNonNegativeBigInt(res.memoryBytes),
      );
      reservedStorageByHost.set(
        hostId,
        (reservedStorageByHost.get(hostId) ?? 0n) + parseNonNegativeBigInt(res.storageBytes),
      );
    }
  }

  const telemetryRows = await db
    .select({
      hostId: hostAgentHeartbeats.hostId,
      telemetrySnapshot: hostAgentHeartbeats.telemetrySnapshot,
    })
    .from(hostAgentHeartbeats)
    .where(
      and(
        inArray(hostAgentHeartbeats.hostId, hostIds),
        eq(hostAgentHeartbeats.component, "host_agent"),
      ),
    );

  const telemetryByHost = new Map<string, Record<string, unknown>>();
  for (const row of telemetryRows) {
    if (row.telemetrySnapshot && typeof row.telemetrySnapshot === "object") {
      telemetryByHost.set(row.hostId, row.telemetrySnapshot as Record<string, unknown>);
    }
  }

  return poolHosts.map((host) => {
    const totalCpuMilli = Math.max(0, host.totalCpuMilli);
    const totalMemoryBytes = parseNonNegativeBigInt(host.totalMemoryBytes);
    const totalStorageBytes = parseNonNegativeBigInt(host.totalStorageBytes);

    const reservedCpu = reservedCpuByHost.get(host.id) ?? 0;
    const reservedMem = reservedMemByHost.get(host.id) ?? 0n;
    const reservedStorage = reservedStorageByHost.get(host.id) ?? 0n;

    const snapshot = telemetryByHost.get(host.id);
    const rawCpuPct = snapshot?.["cpuUsagePercent"];
    const cpuPct =
      typeof rawCpuPct === "number" && Number.isFinite(rawCpuPct)
        ? Math.min(100, Math.max(0, rawCpuPct))
        : 0;
    const telemetryCpu = Math.round((cpuPct / 100) * totalCpuMilli);
    const telemetryMem = parseNonNegativeBigInt(snapshot?.["memoryUsedBytes"]);
    const telemetryStorage = parseNonNegativeBigInt(snapshot?.["storageUsedBytes"]);

    const effectiveUsedCpu = Math.max(reservedCpu, telemetryCpu);
    const effectiveUsedMem = maxBigInt(reservedMem, telemetryMem);
    const effectiveUsedStorage = maxBigInt(reservedStorage, telemetryStorage);

    const freeCpuMilli = Math.max(0, totalCpuMilli - effectiveUsedCpu);
    const freeMemoryBig =
      totalMemoryBytes > effectiveUsedMem ? totalMemoryBytes - effectiveUsedMem : 0n;
    const freeStorageBig =
      totalStorageBytes > effectiveUsedStorage ? totalStorageBytes - effectiveUsedStorage : 0n;

    return {
      hostId: host.id,
      faultDomainId: host.faultDomainId ?? null,
      status: host.status,
      enrollmentStatus: host.enrollmentStatus,
      nodeRoles: [...host.nodeRoles],
      sharedReadinessReady: isSnapshotSharedReady(host.sharedReadinessSnapshot),
      freeCpuMilli,
      freeMemoryBytes: Number(
        freeMemoryBig > BigInt(Number.MAX_SAFE_INTEGER)
          ? BigInt(Number.MAX_SAFE_INTEGER)
          : freeMemoryBig,
      ),
      freeStorageBytes: Number(
        freeStorageBig > BigInt(Number.MAX_SAFE_INTEGER)
          ? BigInt(Number.MAX_SAFE_INTEGER)
          : freeStorageBig,
      ),
    };
  });
}
