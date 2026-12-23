// Per-organization application stack limit (organizations.max_app_stacks, NULL = unlimited) and the resource-quota charge
// of the desired revision. Lock order: organization row FOR NO KEY UPDATE, then the resource_quotas row FOR UPDATE.

import type { ErrorCode } from "@hosting-panel/contracts";
import { and, asc, count, eq, inArray, isNull, type AnyColumn, type SQL } from "drizzle-orm";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import { appStacks, hostAllocations, organizations, resourceQuotas } from "./schema.js";

export type AppStackQuotaField = "appStacks" | "cpuMilli" | "memoryBytes";

export class AppStackQuotaError extends Error {
  readonly code = "QUOTA_EXCEEDED" as const;
  readonly reason = "STACK_QUOTA_EXCEEDED" as const;

  constructor(
    readonly field: AppStackQuotaField,
    readonly used: number,
    readonly limit: number,
  ) {
    super(`Application stack quota exceeded for ${field} (${String(used)} of ${String(limit)}).`);
    this.name = "AppStackQuotaError";
  }
}

export interface AppStackLimitUsage {
  readonly maxAppStacks: number | null;
  readonly usedAppStacks: number;
}

interface AppStackQuotaTotals {
  readonly componentCount: number;
  readonly cpuMilli: number;
  readonly memoryBytes: number;
}

async function countLiveAppStacks(db: DatabaseExecutor, organizationId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(appStacks)
    .where(and(eq(appStacks.organizationId, organizationId), isNull(appStacks.deletedAt)));
  return row?.n ?? 0;
}

/** Inside a transaction: locks the organizations row FOR NO KEY UPDATE, then counts its live (not deleted) stacks. */
export async function lockAppStackLimitUsage(tx: DatabaseExecutor, organizationId: string): Promise<AppStackLimitUsage> {
  const [org] = await tx
    .select({ maxAppStacks: organizations.maxAppStacks })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
    .for("no key update");
  if (!org) {
    throw Object.assign(new Error(`Organization '${organizationId}' not found`), { code: "NOT_FOUND" satisfies ErrorCode });
  }
  return { maxAppStacks: org.maxAppStacks, usedAppStacks: await countLiveAppStacks(tx, organizationId) };
}

/** Unlocked live-stack count per organization, for read models; organizations without stacks map to 0. */
export async function countAppStacksByOrganization(
  db: DatabaseExecutor,
  organizationIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map(organizationIds.map((id) => [id, 0]));
  if (organizationIds.length === 0) return counts;
  const rows = await db
    .select({ organizationId: appStacks.organizationId, n: count() })
    .from(appStacks)
    .where(and(inArray(appStacks.organizationId, [...organizationIds]), isNull(appStacks.deletedAt)))
    .groupBy(appStacks.organizationId);
  for (const row of rows) counts.set(row.organizationId, row.n);
  return counts;
}

/** Own transaction (a savepoint when nested): sets max_app_stacks (null = unlimited). Unknown organization gives null. */
export async function updateOrganizationAppStackLimitTransactional(
  db: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly maxAppStacks: number | null },
): Promise<{ previousMaxAppStacks: number | null; maxAppStacks: number | null; usedAppStacks: number } | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ maxAppStacks: organizations.maxAppStacks })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .for("no key update");
    if (!current) return null;
    await tx
      .update(organizations)
      .set({ maxAppStacks: input.maxAppStacks, updatedAt: new Date() })
      .where(eq(organizations.id, input.organizationId));
    return {
      previousMaxAppStacks: current.maxAppStacks,
      maxAppStacks: input.maxAppStacks,
      usedAppStacks: await countLiveAppStacks(tx, input.organizationId),
    };
  });
}

// The allocation a new application of an organization is placed on, and so charged to: its oldest active dedicated one.
// One rule for findAppStackAllocation, for the read of the maxima and for their write.
const appStackAllocationWhere = (organization: SQL) =>
  and(organization, eq(hostAllocations.status, "active"), eq(hostAllocations.hostingMode, "dedicated"), eq(hostAllocations.dedicatedScope, true));
const APP_STACK_ALLOCATION_ORDER = [asc(hostAllocations.createdAt), asc(hostAllocations.id)] as const;

// The quota row of an allocation (the lowest id when there are several), where a first charge looks. The ids may be columns.
const quotaOfAllocationWhere = (organizationId: string | AnyColumn, hostAllocationId: string | AnyColumn) =>
  and(eq(resourceQuotas.organizationId, organizationId), eq(resourceQuotas.hostAllocationId, hostAllocationId));

/** The organisation's active Dedicated allocation (oldest first). */
export async function findAppStackAllocation(db: DatabaseExecutor, organizationId: string, allocationId?: string): Promise<{ id: string; hostId: string } | null> {
  const [row] = await db
    .select({ id: hostAllocations.id, hostId: hostAllocations.hostId })
    .from(hostAllocations)
    .where(and(appStackAllocationWhere(eq(hostAllocations.organizationId, organizationId)), allocationId ? eq(hostAllocations.id, allocationId) : undefined))
    .orderBy(...APP_STACK_ALLOCATION_ORDER)
    .limit(1);
  return row ?? null;
}

/** The processor and memory maxima of a customer's quota row and what is in use (memory in bytes, as numbers). */
export interface ResourceLimitsUsage {
  readonly maxCpuMilli: number;
  readonly maxMemoryBytes: number;
  readonly usedCpuMilli: number;
  readonly usedMemoryBytes: number;
}

/**
 * Per organization, for read models, the maxima and the use of the quota row a new application is charged to: the row
 * of the allocation findAppStackAllocation chooses (the lowest id when it has several). An organization with no such
 * allocation, or none with a quota row, is left out. One query for all of them. The use is that of the row shown; an
 * application installed earlier can be charged to another row (a stack keeps the row of its first charge).
 */
export async function listResourceLimitsByOrganization(
  db: DatabaseExecutor,
  organizationIds: readonly string[],
): Promise<Map<string, ResourceLimitsUsage>> {
  const limits = new Map<string, ResourceLimitsUsage>();
  if (organizationIds.length === 0) return limits;
  const rows = await db
    .select({ organizationId: hostAllocations.organizationId, quota: resourceQuotas })
    .from(hostAllocations)
    .leftJoin(resourceQuotas, quotaOfAllocationWhere(hostAllocations.organizationId, hostAllocations.id))
    .where(appStackAllocationWhere(inArray(hostAllocations.organizationId, [...organizationIds])))
    .orderBy(...APP_STACK_ALLOCATION_ORDER, asc(resourceQuotas.id));
  const seen = new Set<string>();
  for (const { organizationId, quota } of rows) {
    // The first row of an organization is that of its chosen allocation, which may have no quota row at all.
    if (seen.has(organizationId)) continue;
    seen.add(organizationId);
    if (!quota) continue;
    limits.set(organizationId, {
      maxCpuMilli: quota.maxCpuMilli,
      maxMemoryBytes: Number(quota.maxMemoryBytes),
      usedCpuMilli: quota.usedCpuMilli,
      usedMemoryBytes: Number(quota.usedMemoryBytes),
    });
  }
  return limits;
}

/**
 * Own transaction (a savepoint when nested): sets max_cpu_milli and max_memory_bytes of the quota row a new application
 * of the customer is charged to (as the list reads it: the row of the allocation findAppStackAllocation chooses, the
 * lowest id when it has several). It takes the charge's locks in the charge's order, the organizations row FOR NO KEY
 * UPDATE and then the quota row FOR UPDATE (the allocation is read between them, with no lock), so a write waits for a
 * charge in flight and a charge sees the new maxima whole. A maximum below the use is written as it is: it refuses new
 * charges and releases nothing. Never creates the row: an unknown organization, one with no such allocation and one
 * whose allocation has no quota row give null.
 */
export async function updateOrganizationResourceLimitsTransactional(
  db: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly maxCpuMilli: number; readonly maxMemoryBytes: number },
): Promise<(ResourceLimitsUsage & { previousMaxCpuMilli: number; previousMaxMemoryBytes: number }) | null> {
  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .for("no key update");
    if (!org) return null;
    const allocation = await findAppStackAllocation(tx, input.organizationId);
    if (!allocation) return null;
    const [quota] = await tx
      .select()
      .from(resourceQuotas)
      .where(quotaOfAllocationWhere(input.organizationId, allocation.id))
      .orderBy(asc(resourceQuotas.id))
      .limit(1)
      .for("update");
    if (!quota) return null;
    await tx
      .update(resourceQuotas)
      .set({ maxCpuMilli: input.maxCpuMilli, maxMemoryBytes: String(input.maxMemoryBytes), updatedAt: new Date() })
      .where(eq(resourceQuotas.id, quota.id));
    return {
      previousMaxCpuMilli: quota.maxCpuMilli,
      previousMaxMemoryBytes: Number(quota.maxMemoryBytes),
      maxCpuMilli: input.maxCpuMilli,
      maxMemoryBytes: input.maxMemoryBytes,
      usedCpuMilli: quota.usedCpuMilli,
      usedMemoryBytes: Number(quota.usedMemoryBytes),
    };
  });
}

/**
 * Inside the stack writer's transaction, after the stack row lock: applies next − previous to the organization's
 * resource_quotas row (FOR UPDATE), refusing a positive delta of processor or memory that would pass its maximum. The
 * count of components (used_services) is kept but never refused: max_services is the default of the earlier generic
 * services (20, no setter), and the processor and memory every component asks for already bound the count. The
 * row is looked up only on the first charge (no quota id and no previous revision) and its id recorded on the stack; a
 * stack charged nothing then is never charged. `next: null` releases the previous totals and clears the stack's quota id.
 */
export async function chargeAppStackQuota(
  tx: DatabaseExecutor,
  input: {
    readonly organizationId: string;
    readonly stackId: string;
    readonly hostAllocationId: string;
    readonly resourceQuotaId: string | null;
    readonly previous: AppStackQuotaTotals | null;
    readonly next: AppStackQuotaTotals | null;
    /** Taking back a charge to what runs: never refused, even past a maximum lowered since. */
    readonly restore?: boolean;
  },
): Promise<{ resourceQuotaId: string | null }> {
  const { organizationId, stackId, previous, next } = input;
  const first = input.resourceQuotaId === null && previous === null && next !== null;
  if (input.resourceQuotaId === null && !first) return { resourceQuotaId: null };
  const [quota] = await tx
    .select()
    .from(resourceQuotas)
    .where(
      input.resourceQuotaId === null
        ? quotaOfAllocationWhere(organizationId, input.hostAllocationId)
        : and(eq(resourceQuotas.organizationId, organizationId), eq(resourceQuotas.id, input.resourceQuotaId)),
    )
    .orderBy(asc(resourceQuotas.id))
    .limit(1)
    .for("update");
  if (!quota) return { resourceQuotaId: null };

  const components = (next?.componentCount ?? 0) - (previous?.componentCount ?? 0);
  const cpuMilli = (next?.cpuMilli ?? 0) - (previous?.cpuMilli ?? 0);
  const memoryBytes = BigInt(next?.memoryBytes ?? 0) - BigInt(previous?.memoryBytes ?? 0);
  const usedMemory = BigInt(quota.usedMemoryBytes);
  const maxMemory = BigInt(quota.maxMemoryBytes);
  const enforced = input.restore !== true;
  if (enforced && cpuMilli > 0 && quota.usedCpuMilli + cpuMilli > quota.maxCpuMilli) {
    throw new AppStackQuotaError("cpuMilli", quota.usedCpuMilli, quota.maxCpuMilli);
  }
  if (enforced && memoryBytes > 0n && usedMemory + memoryBytes > maxMemory) {
    throw new AppStackQuotaError("memoryBytes", Number(usedMemory), Number(maxMemory));
  }

  const memory = usedMemory + memoryBytes;
  await tx
    .update(resourceQuotas)
    .set({
      usedServices: Math.max(0, quota.usedServices + components),
      usedCpuMilli: Math.max(0, quota.usedCpuMilli + cpuMilli),
      usedMemoryBytes: (memory > 0n ? memory : 0n).toString(),
      updatedAt: new Date(),
    })
    .where(eq(resourceQuotas.id, quota.id));
  const resourceQuotaId = next === null ? null : quota.id;
  if (resourceQuotaId !== input.resourceQuotaId) {
    await tx
      .update(appStacks)
      .set({ resourceQuotaId })
      .where(and(eq(appStacks.id, stackId), eq(appStacks.organizationId, organizationId)));
  }
  return { resourceQuotaId };
}
