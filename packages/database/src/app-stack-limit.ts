// Per-organization application stack limit (organizations.max_app_stacks, NULL = unlimited) and the resource-quota charge
// of the desired revision. Lock order: organization row FOR NO KEY UPDATE, then the resource_quotas row FOR UPDATE.

import type { ErrorCode } from "@hosting-panel/contracts";
import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import { appStacks, organizations, resourceQuotas } from "./schema.js";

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
    .where(eq(organizations.id, organizationId))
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
      .where(eq(organizations.id, input.organizationId))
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

/** The processor and memory maxima of a customer's quota row and what is in use (memory in bytes, as numbers). */
export interface ResourceLimitsUsage {
  readonly maxCpuMilli: number;
  readonly maxMemoryBytes: number;
  readonly usedCpuMilli: number;
  readonly usedMemoryBytes: number;
}

/**
 * Per organization, for read models, the maxima and the use of its quota row (the lowest id when there are several, the
 * row the charge takes); organizations without a quota row are left out. One query for all of them.
 */
export async function listResourceLimitsByOrganization(
  db: DatabaseExecutor,
  organizationIds: readonly string[],
): Promise<Map<string, ResourceLimitsUsage>> {
  const limits = new Map<string, ResourceLimitsUsage>();
  if (organizationIds.length === 0) return limits;
  const rows = await db
    .select()
    .from(resourceQuotas)
    .where(inArray(resourceQuotas.organizationId, [...organizationIds]))
    .orderBy(asc(resourceQuotas.id));
  for (const row of rows) {
    if (limits.has(row.organizationId)) continue;
    limits.set(row.organizationId, {
      maxCpuMilli: row.maxCpuMilli,
      maxMemoryBytes: Number(row.maxMemoryBytes),
      usedCpuMilli: row.usedCpuMilli,
      usedMemoryBytes: Number(row.usedMemoryBytes),
    });
  }
  return limits;
}

/**
 * Own transaction (a savepoint when nested): sets max_cpu_milli and max_memory_bytes of the customer's quota row (the
 * lowest id when there are several, the row the charge takes). It takes the charge's locks in the charge's order, the
 * organizations row FOR NO KEY UPDATE and then the quota row FOR UPDATE, so a write waits for a charge in flight and a
 * charge sees the new maxima whole. A maximum below the use is written as it is: it refuses new charges and releases
 * nothing. Never creates the row: an unknown organization and one with no quota row give null.
 */
export async function updateOrganizationResourceLimitsTransactional(
  db: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly maxCpuMilli: number; readonly maxMemoryBytes: number },
): Promise<(ResourceLimitsUsage & { previousMaxCpuMilli: number; previousMaxMemoryBytes: number }) | null> {
  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .for("no key update");
    if (!org) return null;
    const [quota] = await tx
      .select()
      .from(resourceQuotas)
      .where(eq(resourceQuotas.organizationId, input.organizationId))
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
        ? and(eq(resourceQuotas.organizationId, organizationId), eq(resourceQuotas.hostAllocationId, input.hostAllocationId))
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
