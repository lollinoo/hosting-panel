import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { and, asc, eq, exists, inArray, isNull, ne, not, sql } from "drizzle-orm";
import {
  PLATFORM_OPS_ORG_ID,
  SHARED_READINESS_GATE_KEYS,
  canTransitionOperation,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
  isTerminalOperationStatus,
  type AuditActorType,
  type DomainStatus,
  type ErrorCode,
  type HostStatus,
  type HostingMode,
  type NodeTransportMode,
  type OperationKind,
  type OperationResourceType,
  type OperationStatus,
  type PhpVersion,
  type ServiceDesiredStatus,
  type SharedReadinessGateKey,
  type SharedReadinessReport,
  type SiteStatus,
  type SiteTemplateParameterEntry,
  type SiteTypeKey,
} from "@hosting-panel/contracts";
import {
  buildImmutableStackRevision,
  rebindDockerResource,
} from "@hosting-panel/hosting-domain";
import {
  evaluateHostAllocationAdmission,
  evaluateQuotaAdmission,
  validateDeclarativeServiceInput,
} from "@hosting-panel/policy-engine";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import {
  appStacks,
  auditEvents,
  dockerResources,
  domains,
  faultDomains,
  hostAllocations,
  hosts,
  nodePools,
  observedStates,
  operationSteps,
  operations,
  organizations,
  outboxEvents,
  quotaReservations,
  resourceQuotas,
  serviceInstances,
  serviceTemplates,
  sites,
  stackRevisions,
} from "./schema.js";
import { assertSiteLimitAvailable } from "./site-limit.js";
import { assertNoManualCapture } from "./tls-coverage.js";

function generatePrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export interface AllocateHostInput {
  readonly hostId: string;
  readonly organizationId: string;
  readonly hostingMode?: HostingMode;
  readonly actorId?: string;
  readonly initialQuotaLimits?: {
    readonly maxSites: number;
    readonly maxServices: number;
    readonly maxCpuMilli: number;
    readonly maxMemoryBytes: string;
    readonly maxStorageBytes: string;
  };
}

export async function allocateHostTransactional(
  db: HostingPanelDatabase,
  input: AllocateHostInput,
) {
  return db.transaction(async (tx) => {
    // The customer first, before any write: a missing or removed one takes no server, and the lock (shared with the
    // removal, which locks the same row FOR UPDATE) keeps it from being removed while the allocation is written.
    // The customer row is locked before the host row, and the removal never locks a host row. All allocation helpers
    // (including ensureSiteHostAllocationTransactional and ensureAdminHoldingAllocation) follow this exact order.
    const [customer] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .for("no key update");
    if (!customer) {
      throw Object.assign(new Error(`Organization '${input.organizationId}' not found`), {
        code: "NOT_FOUND" satisfies ErrorCode,
      });
    }

    // Lock host row FOR UPDATE to prevent concurrent races
    const hostRows = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, input.hostId))
      .for("update");

    const host = hostRows[0];
    if (!host) {
      const err = new Error(`Host '${input.hostId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    // Read existing allocations for this host
    const existing = await tx
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.hostId, input.hostId));

    // Enforce AC-F1-01 under concurrency
    const targetMode = input.hostingMode ?? host.hostingMode;
    const admission = evaluateHostAllocationAdmission(
      host,
      input.organizationId,
      existing,
      targetMode,
    );

    if (!admission.admitted) {
      const err = new Error(admission.reason);
      (err as unknown as { code: ErrorCode }).code = admission.errorCode ?? "HOST_POLICY_DENIED";
      throw err;
    }

    const allocationId = generatePrefixedId("alloc");
    const [allocation] = await tx
      .insert(hostAllocations)
      .values({
        id: allocationId,
        hostId: input.hostId,
        organizationId: input.organizationId,
        status: "active",
        hostingMode: targetMode,
        dedicatedScope: targetMode === "dedicated",
      })
      .returning();

    const quotaId = generatePrefixedId("qta");
    const limits = input.initialQuotaLimits ?? {
      maxSites: 10,
      maxServices: 20,
      maxCpuMilli: host.totalCpuMilli,
      maxMemoryBytes: host.totalMemoryBytes,
      maxStorageBytes: host.totalStorageBytes,
    };

    const [quota] = await tx
      .insert(resourceQuotas)
      .values({
        id: quotaId,
        organizationId: input.organizationId,
        hostAllocationId: allocationId,
        maxSites: limits.maxSites,
        maxServices: limits.maxServices,
        maxCpuMilli: limits.maxCpuMilli,
        maxMemoryBytes: limits.maxMemoryBytes,
        maxStorageBytes: limits.maxStorageBytes,
        usedSites: 0,
        usedServices: 0,
        usedCpuMilli: 0,
        usedMemoryBytes: "0",
        usedStorageBytes: "0",
      })
      .returning();

    await appendAuditEvent(tx, {
      actorId: input.actorId ?? null,
      actorType: "user",
      organizationId: input.organizationId,
      action: "allocation.create",
      targetType: "host_allocation",
      targetId: allocationId,
      details: {
        hostId: input.hostId,
        hostingMode: targetMode,
      },
    });

    return { allocation: allocation!, quota: quota! };
  });
}

export type SiteHostAllocationErrorReason =
  | "organization_not_found"
  | "host_not_found"
  | "pool_not_active"
  | "host_not_ready"
  | "host_not_enrolled"
  | "host_revoked"
  | "host_not_worker"
  | "placement_not_allowed"
  | "shared_mode_gated"
  | "dedicated_host_occupied"
  | "host_policy_denied";

export class SiteHostAllocationError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly reason: SiteHostAllocationErrorReason,
    message: string,
    readonly failedGates?: readonly SharedReadinessGateKey[],
  ) {
    super(message);
    this.name = "SiteHostAllocationError";
  }
}

export interface EnsureSiteHostAllocationInput {
  readonly hostId: string;
  readonly organizationId: string;
  /** When true (default), hosts in an active shared node pool are admitted based on verified shared-readiness gates. */
  readonly allowSharedPoolReady?: boolean;
  /** When true, rejects if no active allocation already exists for (organizationId, hostId); never auto-creates one. */
  readonly requireExistingAllocation?: boolean;
  /** When true, requires the target host to include the "worker" node role. */
  readonly requireWorkerRole?: boolean;
  readonly actorId?: string;
  readonly initialQuotaLimits?: AllocateHostInput["initialQuotaLimits"];
}

export interface EnsureSiteHostAllocationResult {
  readonly allocation: typeof hostAllocations.$inferSelect;
  readonly host: typeof hosts.$inferSelect;
  readonly created: boolean;
}

export function isSnapshotSharedReady(snapshot: SharedReadinessReport | null | undefined): boolean {
  if (!snapshot || snapshot.ready !== true) {
    return false;
  }
  return SHARED_READINESS_GATE_KEYS.every((key) => snapshot.gates?.[key]?.passed === true);
}

function getFailedSharedReadinessGates(
  snapshot: SharedReadinessReport | null | undefined,
): SharedReadinessGateKey[] {
  if (!snapshot) {
    return [...SHARED_READINESS_GATE_KEYS];
  }
  return SHARED_READINESS_GATE_KEYS.filter((key) => snapshot.gates?.[key]?.passed !== true);
}

function mapHostAdmissionError(
  errorCode: ErrorCode | null,
  message: string,
  hostStatus: HostStatus,
): SiteHostAllocationError {
  const code = errorCode ?? "HOST_POLICY_DENIED";
  let reason: SiteHostAllocationErrorReason = "host_policy_denied";
  let safeMessage = message;
  if (code === "DEDICATED_HOST_OCCUPIED") {
    reason = "dedicated_host_occupied";
    safeMessage = "The selected dedicated server is already occupied by another organization.";
  } else if (code === "SHARED_MODE_GATED") {
    reason = "shared_mode_gated";
  } else if (hostStatus !== "ready") {
    reason = "host_not_ready";
    safeMessage = "The selected server is not ready for site placement.";
  }
  return new SiteHostAllocationError(code, reason, safeMessage);
}

/**
 * Ensures an active `host_allocations` row exists for `(organizationId, hostId)` without duplicating rows.
 *
 * Lock order: `organizations` (`FOR NO KEY UPDATE`) before `hosts` (`FOR UPDATE`), matching
 * `allocateHostTransactional` so concurrent allocations and org removals never deadlock.
 * Runs in a savepoint when passed an existing transaction, or opens a new transaction when passed a database.
 */
export async function ensureSiteHostAllocationTransactional(
  dbOrTx: DatabaseExecutor,
  input: EnsureSiteHostAllocationInput,
): Promise<EnsureSiteHostAllocationResult> {
  return dbOrTx.transaction(async (tx) => {
    // 1. Lock organization row before host row to preserve deadlock-free lock ordering with allocateHostTransactional.
    const [customer] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .for("no key update");
    if (!customer) {
      throw new SiteHostAllocationError(
        "NOT_FOUND",
        "organization_not_found",
        "The requested organization was not found.",
      );
    }

    // 2. Lock target host row FOR UPDATE to serialize concurrent allocation checks and creation on this host.
    const [host] = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, input.hostId))
      .for("update");
    if (!host) {
      throw new SiteHostAllocationError(
        "NOT_FOUND",
        "host_not_found",
        "The selected server was not found.",
      );
    }

    // 3. Enforce host and pool placement eligibility BEFORE reusing or creating an allocation.
    if (host.enrollmentStatus === "revoked") {
      throw new SiteHostAllocationError(
        "HOST_POLICY_DENIED",
        "host_revoked",
        "The selected server's enrollment has been revoked and cannot accept allocations.",
      );
    }
    if (host.enrollmentStatus !== "enrolled") {
      throw new SiteHostAllocationError(
        "HOST_POLICY_DENIED",
        "host_not_enrolled",
        "The selected server is not enrolled and cannot host sites.",
      );
    }
    if (host.status !== "ready") {
      throw new SiteHostAllocationError(
        "HOST_POLICY_DENIED",
        "host_not_ready",
        "The selected server is not ready for site placement.",
      );
    }
    if (input.requireWorkerRole === true && !host.nodeRoles.includes("worker")) {
      throw new SiteHostAllocationError(
        "HOST_POLICY_DENIED",
        "host_not_worker",
        "The selected server does not have the worker role and cannot host sites.",
      );
    }

    const pool = host.nodePoolId
      ? (await tx.select().from(nodePools).where(eq(nodePools.id, host.nodePoolId)).limit(1))[0] ?? null
      : null;

    const allowSharedPoolReady = input.allowSharedPoolReady ?? true;

    if (pool) {
      if (pool.status !== "active") {
        throw new SiteHostAllocationError(
          "HOST_POLICY_DENIED",
          "pool_not_active",
          "The selected node pool is not active for site placement.",
        );
      }
      if (pool.isolationPolicy === "shared" && allowSharedPoolReady) {
        if (!isSnapshotSharedReady(host.sharedReadinessSnapshot)) {
          const failedGates = getFailedSharedReadinessGates(host.sharedReadinessSnapshot);
          throw new SiteHostAllocationError(
            "SHARED_MODE_GATED",
            "shared_mode_gated",
            failedGates.length > 0
              ? `The selected server in the shared pool is not shared-ready (failing gates: ${failedGates.join(", ")}).`
              : "The selected server in the shared pool is not shared-ready.",
            failedGates,
          );
        }
      }
      if (
        pool.isolationPolicy === "dedicated" &&
        input.organizationId !== PLATFORM_OPS_ORG_ID &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== input.organizationId
      ) {
        throw new SiteHostAllocationError(
          "DEDICATED_HOST_OCCUPIED",
          "dedicated_host_occupied",
          "The selected dedicated node pool is already assigned to another organization.",
        );
      }
    }

    // 4. Deduplicate: return any existing active allocation for (organizationId, hostId), or enforce requireExistingAllocation.
    const [existingActive] = await tx
      .select()
      .from(hostAllocations)
      .where(
        and(
          eq(hostAllocations.organizationId, input.organizationId),
          eq(hostAllocations.hostId, input.hostId),
          eq(hostAllocations.status, "active"),
        ),
      )
      .orderBy(asc(hostAllocations.createdAt), asc(hostAllocations.id))
      .limit(1);

    if (existingActive) {
      return { allocation: existingActive, host, created: false };
    }

    if (input.requireExistingAllocation === true) {
      throw new SiteHostAllocationError(
        "HOST_POLICY_DENIED",
        "placement_not_allowed",
        "This organization is not allowed to place sites on the selected server.",
      );
    }

    // 5. Evaluate dedicated/shared host admission policy before inserting a new allocation.
    const existing = await tx
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.hostId, input.hostId));

    let targetMode: HostingMode;
    let dedicatedScope: boolean;

    if (pool) {
      if (pool.isolationPolicy === "shared") {
        if (!allowSharedPoolReady) {
          const admission = evaluateHostAllocationAdmission(
            host,
            input.organizationId,
            existing,
            "shared",
          );
          if (!admission.admitted) {
            throw mapHostAdmissionError(admission.errorCode, admission.reason, host.status);
          }
        }
        targetMode = "shared";
        dedicatedScope = false;
      } else {
        const admission = evaluateHostAllocationAdmission(
          host,
          input.organizationId,
          existing,
          "dedicated",
        );
        if (!admission.admitted) {
          throw mapHostAdmissionError(admission.errorCode, admission.reason, host.status);
        }
        targetMode = "dedicated";
        dedicatedScope = true;
      }
    } else {
      targetMode = host.hostingMode;
      const admission = evaluateHostAllocationAdmission(
        host,
        input.organizationId,
        existing,
        targetMode,
      );
      if (!admission.admitted) {
        throw mapHostAdmissionError(admission.errorCode, admission.reason, host.status);
      }
      dedicatedScope = targetMode === "dedicated";
    }

    // 5. Insert allocation, default quota for this allocation, and audit record.
    const allocationId = generatePrefixedId("alloc");
    const [allocation] = await tx
      .insert(hostAllocations)
      .values({
        id: allocationId,
        hostId: input.hostId,
        organizationId: input.organizationId,
        status: "active",
        hostingMode: targetMode,
        dedicatedScope,
      })
      .returning();

    const limits = input.initialQuotaLimits ?? {
      maxSites: 10,
      maxServices: 20,
      maxCpuMilli: host.totalCpuMilli,
      maxMemoryBytes: host.totalMemoryBytes,
      maxStorageBytes: host.totalStorageBytes,
    };

    await tx.insert(resourceQuotas).values({
      id: generatePrefixedId("qta"),
      organizationId: input.organizationId,
      hostAllocationId: allocationId,
      maxSites: limits.maxSites,
      maxServices: limits.maxServices,
      maxCpuMilli: limits.maxCpuMilli,
      maxMemoryBytes: limits.maxMemoryBytes,
      maxStorageBytes: limits.maxStorageBytes,
      usedSites: 0,
      usedServices: 0,
      usedCpuMilli: 0,
      usedMemoryBytes: "0",
      usedStorageBytes: "0",
    });

    await appendAuditEvent(tx, {
      actorId: input.actorId ?? null,
      actorType: "user",
      organizationId: input.organizationId,
      action: "allocation.create",
      targetType: "host_allocation",
      targetId: allocationId,
      details: {
        hostId: input.hostId,
        hostingMode: targetMode,
        ...(pool ? { nodePoolId: pool.id } : {}),
      },
    });

    return { allocation: allocation!, host, created: true };
  });
}

export interface SiteHostInfo {
  readonly siteId: string;
  readonly hostId: string;
  readonly hostHostname: string;
  readonly transportMode: NodeTransportMode;
  readonly enrollmentStatus: "pending" | "enrolled" | "revoked";
  readonly status: HostStatus;
  readonly nodePoolId: string | null;
  readonly faultDomainName: string | null;
}

/**
 * Batch-resolves host placement metadata for the given site IDs.
 * Returns a Map keyed by `siteId`; unknown site IDs are omitted.
 */
export async function listSiteHostsBySiteIds(
  db: DatabaseExecutor,
  siteIds: readonly string[],
): Promise<Map<string, SiteHostInfo>> {
  const result = new Map<string, SiteHostInfo>();
  const uniqueIds = [...new Set(siteIds)];
  if (uniqueIds.length === 0) {
    return result;
  }

  const rows = await db
    .select({
      siteId: sites.id,
      hostId: hosts.id,
      hostHostname: hosts.hostname,
      transportMode: hosts.transportMode,
      enrollmentStatus: hosts.enrollmentStatus,
      status: hosts.status,
      nodePoolId: hosts.nodePoolId,
      faultDomainName: faultDomains.name,
    })
    .from(sites)
    .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
    .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
    .leftJoin(faultDomains, eq(hosts.faultDomainId, faultDomains.id))
    .where(inArray(sites.id, uniqueIds));

  for (const row of rows) {
    result.set(row.siteId, {
      siteId: row.siteId,
      hostId: row.hostId,
      hostHostname: row.hostHostname,
      transportMode: row.transportMode,
      enrollmentStatus: row.enrollmentStatus,
      status: row.status,
      nodePoolId: row.nodePoolId ?? null,
      faultDomainName: row.faultDomainName ?? null,
    });
  }

  return result;
}

/**
 * Resolves host placement metadata for a single site, or `null` when not found.
 */
export async function findSiteHostInfo(
  db: DatabaseExecutor,
  siteId: string,
): Promise<SiteHostInfo | null> {
  const bySite = await listSiteHostsBySiteIds(db, [siteId]);
  return bySite.get(siteId) ?? null;
}

export interface AppStackHostInfo {
  readonly stackId: string;
  readonly hostId: string;
  readonly hostHostname: string;
  readonly transportMode: NodeTransportMode;
  readonly enrollmentStatus: "pending" | "enrolled" | "revoked";
  readonly status: HostStatus;
  readonly nodePoolId: string | null;
  readonly faultDomainName: string | null;
}

/**
 * Batch-resolves host placement metadata for the given app stack IDs, including soft-deleted stacks
 * (needed for `stack.delete` recovery, `stack.prune`, and archive cleanup).
 * Returns a Map keyed by `stackId`; unknown stack IDs are omitted.
 */
export async function listAppStackHostsByStackIds(
  db: DatabaseExecutor,
  stackIds: readonly string[],
): Promise<Map<string, AppStackHostInfo>> {
  const result = new Map<string, AppStackHostInfo>();
  const uniqueIds = [...new Set(stackIds)];
  if (uniqueIds.length === 0) {
    return result;
  }

  const rows = await db
    .select({
      stackId: appStacks.id,
      stackNodePoolId: appStacks.nodePoolId,
      hostId: hosts.id,
      hostHostname: hosts.hostname,
      transportMode: hosts.transportMode,
      enrollmentStatus: hosts.enrollmentStatus,
      status: hosts.status,
      hostNodePoolId: hosts.nodePoolId,
      faultDomainName: faultDomains.name,
    })
    .from(appStacks)
    .innerJoin(hostAllocations, eq(appStacks.hostAllocationId, hostAllocations.id))
    .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
    .leftJoin(faultDomains, eq(hosts.faultDomainId, faultDomains.id))
    .where(inArray(appStacks.id, uniqueIds));

  for (const row of rows) {
    result.set(row.stackId, {
      stackId: row.stackId,
      hostId: row.hostId,
      hostHostname: row.hostHostname,
      transportMode: row.transportMode,
      enrollmentStatus: row.enrollmentStatus,
      status: row.status,
      nodePoolId: row.stackNodePoolId ?? row.hostNodePoolId ?? null,
      faultDomainName: row.faultDomainName ?? null,
    });
  }

  return result;
}

/**
 * Resolves host placement metadata for a single app stack (including soft-deleted stacks),
 * or `null` when not found.
 */
export async function findAppStackHostInfo(
  db: DatabaseExecutor,
  stackId: string,
): Promise<AppStackHostInfo | null> {
  const byStack = await listAppStackHostsByStackIds(db, [stackId]);
  return byStack.get(stackId) ?? null;
}

/**
 * Returns host IDs currently holding a `pending`, `active`, or `suspended` allocation
 * belonging to a customer organization other than `excludeOrganizationId` (excluding `PLATFORM_OPS_ORG_ID`).
 */
export async function listOccupiedDedicatedHostIds(
  db: DatabaseExecutor,
  excludeOrganizationId?: string | null,
): Promise<Set<string>> {
  const conditions = [
    inArray(hostAllocations.status, ["pending", "active", "suspended"]),
    ne(hostAllocations.organizationId, PLATFORM_OPS_ORG_ID),
  ];
  if (excludeOrganizationId) {
    conditions.push(ne(hostAllocations.organizationId, excludeOrganizationId));
  }

  const rows = await db
    .selectDistinct({ hostId: hostAllocations.hostId })
    .from(hostAllocations)
    .where(and(...conditions));

  return new Set(rows.map((row) => row.hostId));
}

export interface ReserveQuotaInput {
  readonly organizationId: string;
  readonly resourceQuotaId: string;
  readonly idempotencyKey: string;
  readonly demand: {
    readonly sites?: number;
    readonly services?: number;
    readonly cpuMilli?: number;
    readonly memoryBytes?: string;
    readonly storageBytes?: string;
  };
  readonly ttlSeconds?: number;
  readonly actorId?: string;
}

/** The name PostgreSQL gave the UNIQUE of quota_reservations.idempotency_key in 0001_phase1_docker_native.sql. */
const QUOTA_RESERVATION_KEY_CONSTRAINT = "quota_reservations_idempotency_key_key";

export async function reserveQuotaTransactional(
  db: HostingPanelDatabase,
  input: ReserveQuotaInput,
) {
  return db.transaction(async (tx) => {
    // Check idempotency key first. A key replays only inside its organization: the column is unique table-wide, so a
    // key another organization holds is refused below (IDEMPOTENCY_CONFLICT), never answered with that organization's row.
    const existingReservations = await tx
      .select()
      .from(quotaReservations)
      .where(
        and(
          eq(quotaReservations.idempotencyKey, input.idempotencyKey),
          eq(quotaReservations.organizationId, input.organizationId),
        ),
      );

    if (existingReservations[0]) {
      return { reservation: existingReservations[0], idempotentReplay: true };
    }

    // Lock quota row FOR UPDATE
    const quotaRows = await tx
      .select()
      .from(resourceQuotas)
      .where(
        and(
          eq(resourceQuotas.id, input.resourceQuotaId),
          eq(resourceQuotas.organizationId, input.organizationId),
        ),
      )
      .for("update");

    const quota = quotaRows[0];
    if (!quota) {
      const err = new Error(`Resource quota '${input.resourceQuotaId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    // Fetch active pending reservations
    const pending = await tx
      .select()
      .from(quotaReservations)
      .where(
        and(
          eq(quotaReservations.resourceQuotaId, input.resourceQuotaId),
          eq(quotaReservations.status, "pending"),
        ),
      );

    // Enforce AC-F1-07 concurrency check
    const admission = evaluateQuotaAdmission(quota, input.demand, pending);
    if (!admission.admitted) {
      const err = new Error(admission.message);
      (err as unknown as { code: ErrorCode }).code = admission.errorCode ?? "QUOTA_EXCEEDED";
      throw err;
    }

    const reservationId = generatePrefixedId("qres");
    const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 300) * 1000);

    let reservation: typeof quotaReservations.$inferSelect | undefined;
    try {
      [reservation] = await tx
        .insert(quotaReservations)
        .values({
          id: reservationId,
          organizationId: input.organizationId,
          resourceQuotaId: input.resourceQuotaId,
          sites: input.demand.sites ?? 0,
          services: input.demand.services ?? 0,
          cpuMilli: input.demand.cpuMilli ?? 0,
          memoryBytes: input.demand.memoryBytes ?? "0",
          storageBytes: input.demand.storageBytes ?? "0",
          status: "pending",
          idempotencyKey: input.idempotencyKey,
          expiresAt,
        })
        .returning();
    } catch (err) {
      // The key is another organization's (or an identical request still in flight): say so without naming the row or the key.
      // The index's own name, not the column's: the failed statement's text names idempotency_key whatever index refused it.
      if (extractPgUniqueConstraintText(err)?.includes(QUOTA_RESERVATION_KEY_CONSTRAINT)) {
        throw createRepoError("The idempotency key is already in use.", "IDEMPOTENCY_CONFLICT");
      }
      throw err;
    }

    await appendAuditEvent(tx, {
      actorId: input.actorId ?? null,
      actorType: "user",
      organizationId: input.organizationId,
      action: "quota.reserve",
      targetType: "quota_reservation",
      targetId: reservationId,
      details: {
        idempotencyKey: input.idempotencyKey,
        demand: input.demand,
      },
    });

    return { reservation: reservation!, idempotentReplay: false };
  });
}

export async function commitQuotaReservationTransactional(
  db: HostingPanelDatabase,
  reservationId: string,
) {
  return db.transaction(async (tx) => {
    const resRows = await tx
      .select()
      .from(quotaReservations)
      .where(eq(quotaReservations.id, reservationId))
      .for("update");

    const reservation = resRows[0];
    if (!reservation) {
      const err = new Error(`Quota reservation '${reservationId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    if (reservation.status === "committed") {
      return { reservation, alreadyCommitted: true };
    }

    const quotaRows = await tx
      .select()
      .from(resourceQuotas)
      .where(eq(resourceQuotas.id, reservation.resourceQuotaId))
      .for("update");

    const quota = quotaRows[0];
    if (!quota) {
      const err = new Error(`Resource quota '${reservation.resourceQuotaId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    const updatedSites = quota.usedSites + reservation.sites;
    const updatedServices = quota.usedServices + reservation.services;
    const updatedCpu = quota.usedCpuMilli + reservation.cpuMilli;
    const updatedMemory = (
      BigInt(quota.usedMemoryBytes) + BigInt(reservation.memoryBytes)
    ).toString();
    const updatedStorage = (
      BigInt(quota.usedStorageBytes) + BigInt(reservation.storageBytes)
    ).toString();

    const [updatedQuota] = await tx
      .update(resourceQuotas)
      .set({
        usedSites: updatedSites,
        usedServices: updatedServices,
        usedCpuMilli: updatedCpu,
        usedMemoryBytes: updatedMemory,
        usedStorageBytes: updatedStorage,
        updatedAt: new Date(),
      })
      .where(eq(resourceQuotas.id, quota.id))
      .returning();

    const [committedReservation] = await tx
      .update(quotaReservations)
      .set({
        status: "committed",
      })
      .where(eq(quotaReservations.id, reservationId))
      .returning();

    return { reservation: committedReservation!, quota: updatedQuota!, alreadyCommitted: false };
  });
}

export async function releaseQuotaReservationTransactional(
  db: HostingPanelDatabase,
  reservationId: string,
) {
  return db.transaction(async (tx) => {
    const resRows = await tx
      .select()
      .from(quotaReservations)
      .where(eq(quotaReservations.id, reservationId))
      .for("update");

    const reservation = resRows[0];
    if (!reservation) {
      const err = new Error(`Quota reservation '${reservationId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    if (reservation.status === "released") {
      return { reservation, alreadyReleased: true };
    }

    if (reservation.status === "committed") {
      // Revert quota usage
      const quotaRows = await tx
        .select()
        .from(resourceQuotas)
        .where(eq(resourceQuotas.id, reservation.resourceQuotaId))
        .for("update");

      const quota = quotaRows[0];
      if (quota) {
        const revertSites = Math.max(0, quota.usedSites - reservation.sites);
        const revertServices = Math.max(0, quota.usedServices - reservation.services);
        const revertCpu = Math.max(0, quota.usedCpuMilli - reservation.cpuMilli);
        const memDiff = BigInt(quota.usedMemoryBytes) - BigInt(reservation.memoryBytes);
        const revertMem = memDiff > 0n ? memDiff.toString() : "0";
        const storDiff = BigInt(quota.usedStorageBytes) - BigInt(reservation.storageBytes);
        const revertStor = storDiff > 0n ? storDiff.toString() : "0";

        await tx
          .update(resourceQuotas)
          .set({
            usedSites: revertSites,
            usedServices: revertServices,
            usedCpuMilli: revertCpu,
            usedMemoryBytes: revertMem,
            usedStorageBytes: revertStor,
            updatedAt: new Date(),
          })
          .where(eq(resourceQuotas.id, quota.id));
      }
    }

    const [releasedReservation] = await tx
      .update(quotaReservations)
      .set({
        status: "released",
      })
      .where(eq(quotaReservations.id, reservationId))
      .returning();

    return { reservation: releasedReservation!, alreadyReleased: false };
  });
}

export interface CreateSiteInput {
  readonly organizationId: string;
  readonly hostAllocationId: string;
  readonly name: string;
  readonly slug: string;
  readonly initialDomain?: string;
  readonly actorId?: string;
  readonly status?: SiteStatus;
  readonly phpVersion?: PhpVersion | null;
  readonly siteType?: SiteTypeKey | null;
  readonly initialDomainStatus?: DomainStatus;
  readonly templateVersionId?: string | null;
  readonly templateParameters?: readonly SiteTemplateParameterEntry[] | null;
}

export async function createSiteTransactional(
  db: HostingPanelDatabase,
  input: CreateSiteInput,
) {
  return db.transaction(async (tx) => {
    // Verify allocation belongs to organization
    const allocRows = await tx
      .select()
      .from(hostAllocations)
      .where(
        and(
          eq(hostAllocations.id, input.hostAllocationId),
          eq(hostAllocations.organizationId, input.organizationId),
        ),
      );

    if (!allocRows[0]) {
      const err = new Error(
        `Host allocation '${input.hostAllocationId}' not found for organization '${input.organizationId}'`,
      );
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    // Per-customer site limit: locks the organization row, so a concurrent create or limit change waits here.
    await assertSiteLimitAvailable(tx, input.organizationId);

    const siteId = generatePrefixedId("site");
    const [site] = await tx
      .insert(sites)
      .values({
        id: siteId,
        organizationId: input.organizationId,
        hostAllocationId: input.hostAllocationId,
        name: input.name,
        slug: input.slug,
        status: input.status ?? "ready",
        phpVersion: input.phpVersion ?? null,
        siteType: input.siteType ?? null,
        ...(input.templateVersionId ? { templateVersionId: input.templateVersionId } : {}),
        ...(input.templateParameters ? { templateParameters: [...input.templateParameters] } : {}),
      })
      .returning();

    let domainRecord = null;
    if (input.initialDomain) {
      // T5: no published manual certificate may already cover the host (lock order: site row, then TLS state).
      await assertNoManualCapture(tx, input.organizationId, [input.initialDomain]);
      const domainId = generatePrefixedId("dom");
      const [dom] = await tx
        .insert(domains)
        .values({
          id: domainId,
          siteId,
          organizationId: input.organizationId,
          hostname: input.initialDomain,
          isPrimary: true,
          status: input.initialDomainStatus ?? "active",
        })
        .returning();
      domainRecord = dom;
    }

    await appendAuditEvent(tx, {
      actorId: input.actorId ?? null,
      actorType: "user",
      organizationId: input.organizationId,
      action: "site.create",
      targetType: "site",
      targetId: siteId,
      details: {
        slug: input.slug,
        hostAllocationId: input.hostAllocationId,
        initialDomain: input.initialDomain,
      },
    });

    return { site: site!, domain: domainRecord };
  });
}

export interface CreateServiceInput {
  readonly siteId: string;
  readonly organizationId: string;
  readonly serviceTemplateId: string;
  readonly name: string;
  readonly desiredStatus?: ServiceDesiredStatus;
  readonly configuration: Record<string, unknown>;
  readonly secretRefs?: Record<string, string>;
  readonly resourceLimits?: { cpuMilli: number; memoryBytes: string };
  readonly actorId?: string;
}

export async function createServiceWithRevisionTransactional(
  db: HostingPanelDatabase,
  input: CreateServiceInput,
) {
  return db.transaction(async (tx) => {
    // Verify site belongs to organization
    const siteRows = await tx
      .select()
      .from(sites)
      .where(and(eq(sites.id, input.siteId), eq(sites.organizationId, input.organizationId)));

    const site = siteRows[0];
    if (!site) {
      const err = new Error(`Site '${input.siteId}' not found in organization '${input.organizationId}'`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    // Verify template
    const tplRows = await tx
      .select()
      .from(serviceTemplates)
      .where(eq(serviceTemplates.id, input.serviceTemplateId));

    const tpl = tplRows[0];
    if (!tpl) {
      const err = new Error(`Service template '${input.serviceTemplateId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    // Validate declarative input
    const validation = validateDeclarativeServiceInput(
      tpl,
      "dedicated",
      input.configuration,
      input.resourceLimits,
    );

    if (!validation.valid) {
      const err = new Error(validation.message);
      (err as unknown as { code: ErrorCode }).code = validation.errorCode ?? "VALIDATION_ERROR";
      throw err;
    }

    const serviceId = generatePrefixedId("svc");
    const desiredStatus = input.desiredStatus ?? "running";

    // Build immutable stack revision #1
    const revision = buildImmutableStackRevision({
      serviceInstanceId: serviceId,
      organizationId: input.organizationId,
      currentRevisionNumber: 0,
      declarativeConfig: input.configuration,
      secretRefs: input.secretRefs,
      resourceLimits: input.resourceLimits ?? null,
      authorId: input.actorId,
    });

    const [service] = await tx
      .insert(serviceInstances)
      .values({
        id: serviceId,
        siteId: input.siteId,
        organizationId: input.organizationId,
        serviceTemplateId: input.serviceTemplateId,
        name: input.name,
        desiredStatus,
        currentRevisionId: revision.id,
      })
      .returning();

    const [revRecord] = await tx
      .insert(stackRevisions)
      .values({
        id: revision.id,
        serviceInstanceId: serviceId,
        organizationId: input.organizationId,
        revisionNumber: revision.revisionNumber,
        specHash: revision.specHash,
        declarativeConfig: revision.declarativeConfig as Record<string, unknown>,
        secretRefs: revision.secretRefs as Record<string, string>,
        resourceLimits: revision.resourceLimits,
        authorId: revision.authorId,
      })
      .returning();

    const [observed] = await tx
      .insert(observedStates)
      .values({
        id: generatePrefixedId("obs"),
        serviceInstanceId: serviceId,
        observedStatus: desiredStatus,
        observedRevisionHash: revision.specHash,
        outOfBandModified: false,
        rawState: {},
      })
      .returning();

    const dockerRef = `cnt_${serviceId}_${revision.revisionNumber}`;
    const [dockerRes] = await tx
      .insert(dockerResources)
      .values({
        id: generatePrefixedId("dock"),
        siteId: input.siteId,
        serviceInstanceId: serviceId,
        internalDockerRef: dockerRef,
        resourceType: "container",
        status: desiredStatus,
        metadata: { image: tpl.defaultImage },
      })
      .returning();

    await appendAuditEvent(tx, {
      actorId: input.actorId ?? null,
      actorType: "user",
      organizationId: input.organizationId,
      action: "service.create",
      targetType: "service_instance",
      targetId: serviceId,
      details: {
        siteId: input.siteId,
        revisionId: revision.id,
      },
    });

    return {
      service: service!,
      revision: revRecord!,
      observedState: observed!,
      dockerResource: dockerRes!,
    };
  });
}

export interface AppendStackRevisionInput {
  readonly serviceInstanceId: string;
  readonly organizationId: string;
  readonly declarativeConfig: Record<string, unknown>;
  readonly secretRefs?: Record<string, string>;
  readonly resourceLimits?: { cpuMilli: number; memoryBytes: string };
  readonly authorId?: string;
}

export async function appendStackRevisionTransactional(
  db: HostingPanelDatabase,
  input: AppendStackRevisionInput,
) {
  return db.transaction(async (tx) => {
    const svcRows = await tx
      .select()
      .from(serviceInstances)
      .where(
        and(
          eq(serviceInstances.id, input.serviceInstanceId),
          eq(serviceInstances.organizationId, input.organizationId),
        ),
      )
      .for("update");

    const service = svcRows[0];
    if (!service) {
      const err = new Error(
        `Service instance '${input.serviceInstanceId}' not found in organization '${input.organizationId}'`,
      );
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    // Get current max revisionNumber
    const revRows = await tx
      .select()
      .from(stackRevisions)
      .where(eq(stackRevisions.serviceInstanceId, input.serviceInstanceId))
      .orderBy(asc(stackRevisions.revisionNumber));

    const currentMaxRev = revRows.length > 0 ? revRows[revRows.length - 1]!.revisionNumber : 0;

    const revision = buildImmutableStackRevision({
      serviceInstanceId: input.serviceInstanceId,
      organizationId: input.organizationId,
      currentRevisionNumber: currentMaxRev,
      declarativeConfig: input.declarativeConfig,
      secretRefs: input.secretRefs,
      resourceLimits: input.resourceLimits ?? null,
      authorId: input.authorId,
    });

    const [newRevRecord] = await tx
      .insert(stackRevisions)
      .values({
        id: revision.id,
        serviceInstanceId: input.serviceInstanceId,
        organizationId: input.organizationId,
        revisionNumber: revision.revisionNumber,
        specHash: revision.specHash,
        declarativeConfig: revision.declarativeConfig as Record<string, unknown>,
        secretRefs: revision.secretRefs as Record<string, string>,
        resourceLimits: revision.resourceLimits,
        authorId: revision.authorId,
      })
      .returning();

    await tx
      .update(serviceInstances)
      .set({
        currentRevisionId: revision.id,
        updatedAt: new Date(),
      })
      .where(eq(serviceInstances.id, input.serviceInstanceId));

    await appendAuditEvent(tx, {
      actorId: input.authorId ?? null,
      actorType: "user",
      organizationId: input.organizationId,
      action: "service.configuration.manage",
      targetType: "stack_revision",
      targetId: revision.id,
      details: {
        serviceInstanceId: input.serviceInstanceId,
        revisionNumber: revision.revisionNumber,
        specHash: revision.specHash,
      },
    });

    return newRevRecord!;
  });
}

export async function rebindDockerResourceTransactional(
  db: HostingPanelDatabase,
  serviceInstanceId: string,
  newInternalDockerRef: string,
  newStatus?: string,
) {
  return db.transaction(async (tx) => {
    const dockRows = await tx
      .select()
      .from(dockerResources)
      .where(eq(dockerResources.serviceInstanceId, serviceInstanceId))
      .for("update");

    const existing = dockRows[0];
    if (!existing) {
      const err = new Error(`Docker resource for service '${serviceInstanceId}' not found`);
      (err as unknown as { code: ErrorCode }).code = "NOT_FOUND";
      throw err;
    }

    const { updatedResource, siteIdPreserved, serviceInstanceIdPreserved } = rebindDockerResource({
      existingResource: {
        id: existing.id,
        siteId: existing.siteId,
        serviceInstanceId: existing.serviceInstanceId,
        internalDockerRef: existing.internalDockerRef,
        resourceType: existing.resourceType as "container" | "volume" | "network",
        status: existing.status,
        metadata: existing.metadata as Record<string, unknown>,
        createdAt: existing.createdAt.toISOString(),
        updatedAt: existing.updatedAt.toISOString(),
      },
      newInternalDockerRef,
      newStatus,
    });

    const [updated] = await tx
      .update(dockerResources)
      .set({
        internalDockerRef: updatedResource.internalDockerRef,
        status: updatedResource.status,
        metadata: updatedResource.metadata as Record<string, unknown>,
        updatedAt: new Date(),
      })
      .where(eq(dockerResources.id, existing.id))
      .returning();

    return {
      updatedResource: updated!,
      siteIdPreserved,
      serviceInstanceIdPreserved,
    };
  });
}

export const ACTIVE_OPERATION_LOCK_STATUSES = [
  "queued",
  "processing",
  "accepted",
  "reconciling",
  "unknown",
] as const satisfies readonly OperationStatus[];

export const DEFAULT_OPERATION_LEASE_DURATION_MS = 60_000;

function createRepoError(message: string, code: ErrorCode): Error {
  const err = new Error(message);
  (err as unknown as { code: ErrorCode }).code = code;
  return err;
}

/**
 * Refuses an outbox payload that carries a plaintext secret key, a forbidden internal reference or a PEM block, naming
 * the paths and never the values. The enqueue runs it, and so does every later write that adds to a payload.
 */
export function assertOutboxPayloadSafe(payload: Record<string, unknown>): void {
  const violations = [
    ...findPlaintextSecretKeys(payload),
    ...findForbiddenPublicDtoKeys(payload),
    ...findPemValues(payload),
  ];
  if (violations.length > 0) {
    throw createRepoError(
      `Outbox payload must never contain secrets or forbidden internal keys (${violations.join(", ")})`,
      "VALIDATION_ERROR",
    );
  }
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

export interface EnqueueOperationInput {
  readonly organizationId: string;
  readonly kind: OperationKind;
  readonly resourceType: OperationResourceType;
  readonly resourceId: string;
  readonly requestedByUserId?: string;
  readonly targetHostId?: string | null;
  readonly idempotencyKey?: string;
  /** sha256 hex of the canonical request: a replay of the key with another hash is an IDEMPOTENCY_CONFLICT. */
  readonly requestHash?: string;
  readonly lockKey?: string;
  readonly leaseDurationMs?: number;
  readonly leaseExpiresAt?: Date | null;
  readonly outboxPayload?: Record<string, unknown>;
  readonly steps?: readonly { key: string; label: string }[];
}

export async function enqueueOperationTransactional(
  db: HostingPanelDatabase,
  input: EnqueueOperationInput,
) {
  return db.transaction(async (tx) => {
    // 1. Idempotent replay check per (organizationId, idempotencyKey)
    if (input.idempotencyKey) {
      const existingOps = await tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.organizationId, input.organizationId),
            eq(operations.idempotencyKey, input.idempotencyKey),
          ),
        );

      const existingOp = existingOps[0];
      if (existingOp) {
        if (
          existingOp.kind !== input.kind ||
          existingOp.resourceType !== input.resourceType ||
          existingOp.resourceId !== input.resourceId
        ) {
          throw createRepoError(
            `Idempotency key '${input.idempotencyKey}' was already used for a different operation target`,
            "IDEMPOTENCY_CONFLICT",
          );
        }
        if (input.requestHash !== undefined && existingOp.requestHash !== input.requestHash) {
          throw createRepoError(
            `Idempotency key '${input.idempotencyKey}' was already used for a different request`,
            "IDEMPOTENCY_CONFLICT",
          );
        }

        const existingSteps = await tx
          .select()
          .from(operationSteps)
          .where(eq(operationSteps.operationId, existingOp.id))
          .orderBy(asc(operationSteps.id));

        return {
          operation: existingOp,
          steps: existingSteps,
          outbox: null,
          idempotentReplay: true,
        };
      }
    }

    // 2. Active lockKey contention check (AC-F2-06)
    if (input.lockKey) {
      const conflictingOps = await tx
        .select({ id: operations.id, status: operations.status })
        .from(operations)
        .where(
          and(
            eq(operations.lockKey, input.lockKey),
            inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]),
          ),
        );

      if (conflictingOps[0]) {
        throw createRepoError(
          `Resource lock '${input.lockKey}' is currently held by active operation '${conflictingOps[0].id}' (${conflictingOps[0].status})`,
          "RESOURCE_LOCKED",
        );
      }
    }

    const operationId = generatePrefixedId("op");
    const now = new Date();
    const leaseExpiresAt =
      input.leaseExpiresAt !== undefined
        ? input.leaseExpiresAt
        : new Date(now.getTime() + (input.leaseDurationMs ?? DEFAULT_OPERATION_LEASE_DURATION_MS));

    // 3. Enforce zero secrets or forbidden internal references in outbox_events.payload
    const outboxPayload: Record<string, unknown> = {
      ...(input.outboxPayload ?? {}),
      operationId,
      organizationId: input.organizationId,
      kind: input.kind,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
    };

    assertOutboxPayloadSafe(outboxPayload);

    let operation;
    try {
      const inserted = await tx
        .insert(operations)
        .values({
          id: operationId,
          organizationId: input.organizationId,
          kind: input.kind,
          status: "queued",
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          requestedByUserId: input.requestedByUserId ?? null,
          targetHostId: input.targetHostId ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          requestHash: input.requestHash ?? null,
          lockKey: input.lockKey ?? null,
          leaseExpiresAt,
          submittedAt: now,
          updatedAt: now,
        })
        .returning();
      operation = inserted[0];
    } catch (err) {
      const uniqueText = extractPgUniqueConstraintText(err);
      if (uniqueText !== null) {
        if (uniqueText.includes("uq_operations_active_lock")) {
          throw createRepoError(
            `Resource lock '${String(input.lockKey)}' is already held by an active operation`,
            "RESOURCE_LOCKED",
          );
        }
        if (uniqueText.includes("uq_operations_org_idempotency")) {
          throw createRepoError(
            `Idempotency conflict for key '${String(input.idempotencyKey)}'`,
            "IDEMPOTENCY_CONFLICT",
          );
        }
      }
      throw err;
    }

    const createdSteps = [];
    for (const step of input.steps ?? []) {
      const stepId = generatePrefixedId("step");
      const [s] = await tx
        .insert(operationSteps)
        .values({
          id: stepId,
          operationId,
          key: step.key,
          label: step.label,
          status: "pending",
        })
        .returning();
      if (s) {
        createdSteps.push(s);
      }
    }

    const [outbox] = await tx
      .insert(outboxEvents)
      .values({
        id: generatePrefixedId("out"),
        eventType: `operation.queued.${input.kind}`,
        aggregateType: input.resourceType,
        aggregateId: input.resourceId,
        payload: outboxPayload,
        targetHostId: input.targetHostId ?? null,
      })
      .returning();

    // Keep the effective requester on the operation, and link its real operator in the same transaction.
    const visit = requestAudit.getStore()?.impersonation;
    if (visit && input.requestedByUserId === visit.impersonatedUserId) {
      await appendAuditEvent(tx, {
        actorId: input.requestedByUserId,
        action: "admin.impersonation.operation",
        targetType: "operation",
        targetId: operationId,
        details: { operationId, kind: input.kind, resourceType: input.resourceType, resourceId: input.resourceId },
      });
    }

    return {
      operation: operation!,
      steps: createdSteps,
      outbox: outbox!,
      idempotentReplay: false,
    };
  });
}

export async function transitionOperation(
  db: HostingPanelDatabase,
  operationId: string,
  targetStatus: OperationStatus,
  options?: {
    errorCode?: ErrorCode | null;
    errorMessage?: string | null;
    leaseDurationMs?: number;
    leaseExpiresAt?: Date | null;
  },
) {
  return db.transaction(async (tx) => {
    const opRows = await tx
      .select()
      .from(operations)
      .where(eq(operations.id, operationId))
      .for("update");

    const op = opRows[0];
    if (!op) {
      throw createRepoError(`Operation '${operationId}' not found`, "NOT_FOUND");
    }

    if (!canTransitionOperation(op.status, targetStatus)) {
      throw createRepoError(
        `Invalid operation status transition from '${op.status}' to '${targetStatus}'`,
        "VALIDATION_ERROR",
      );
    }

    const isTerminal = isTerminalOperationStatus(targetStatus);
    const now = new Date();

    let nextLeaseExpiresAt: Date | null = op.leaseExpiresAt;
    if (isTerminal) {
      nextLeaseExpiresAt = null;
    } else if (options?.leaseExpiresAt !== undefined) {
      nextLeaseExpiresAt = options.leaseExpiresAt;
    } else if (options?.leaseDurationMs !== undefined) {
      nextLeaseExpiresAt = new Date(now.getTime() + options.leaseDurationMs);
    } else if (targetStatus === "processing" || targetStatus === "accepted") {
      nextLeaseExpiresAt = new Date(now.getTime() + DEFAULT_OPERATION_LEASE_DURATION_MS);
    }

    const [updated] = await tx
      .update(operations)
      .set({
        status: targetStatus,
        startedAt: op.startedAt ?? (targetStatus === "processing" ? now : null),
        completedAt: isTerminal ? now : null,
        leaseExpiresAt: nextLeaseExpiresAt,
        errorCode: options?.errorCode !== undefined ? options.errorCode : op.errorCode,
        errorMessage: options?.errorMessage !== undefined ? options.errorMessage : op.errorMessage,
        updatedAt: now,
      })
      .where(eq(operations.id, operationId))
      .returning();

    return updated!;
  });
}

export type OperationOutcome =
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly errorCode: ErrorCode; readonly errorMessage: string };

/**
 * What the recovery pass asks to be written in the transaction that ends the operation it is recovering: its outbox
 * settle and its `operation.recovered.*` row. `ran` says it was written; `closed` says the pass has left the call.
 */
export interface RecoveryFinish {
  readonly operationId: string;
  readonly finish: (tx: HostingPanelDatabase) => Promise<void>;
  ran: boolean;
  closed: boolean;
}

const recoveryFinishStore = new AsyncLocalStorage<RecoveryFinish>();

export function recoveryFinish(operationId: string, finish: (tx: HostingPanelDatabase) => Promise<void>): RecoveryFinish {
  return { operationId, finish, ran: false, closed: false };
}

/** Runs `recover` with `finish` in reach of `settleOperation`; no caller outside the call sees any change. */
export async function runWithRecoveryFinish<T>(finish: RecoveryFinish, recover: () => Promise<T>): Promise<T> {
  try {
    return await recoveryFinishStore.run(finish, recover);
  } finally {
    finish.closed = true;
  }
}

/**
 * The last write of a transaction that ended `operationId`: runs the pending `finish` for it, once, and gives it back
 * for the caller to `confirmRecoveryFinish` when the transaction has committed (a rolled-back write has not run).
 */
export async function runRecoveryFinish(tx: HostingPanelDatabase, operationId: string): Promise<RecoveryFinish | null> {
  const pending = recoveryFinishStore.getStore();
  if (!pending || pending.closed || pending.ran || pending.operationId !== operationId) return null;
  await pending.finish(tx);
  return pending;
}

export function confirmRecoveryFinish(written: RecoveryFinish | null): void {
  if (written) written.ran = true;
}

/**
 * Settles an operation in one transaction: row locked, caller's writes, end state. False when missing or already ended.
 * `after` runs in the same transaction once the row is terminal: the place to enqueue the next operation on the same
 * lock (the unique index on active locks allows one active operation per key). The recovery pass's own rows follow it.
 */
export async function settleOperation(
  db: HostingPanelDatabase,
  operationId: string,
  outcome: OperationOutcome,
  write?: (tx: HostingPanelDatabase) => Promise<void>,
  after?: (tx: HostingPanelDatabase) => Promise<void>,
): Promise<boolean> {
  try {
    let written: RecoveryFinish | null = null;
    const settled = await db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      const [row] = await tx
        .select({ status: operations.status })
        .from(operations)
        .where(eq(operations.id, operationId))
        .for("update");
      if (!row || isTerminalOperationStatus(row.status)) return false;
      if (outcome.status === "failed" && !canTransitionOperation(row.status, "failed")) return false;
      await write?.(t);
      if (outcome.status === "succeeded") {
        if (row.status !== "reconciling") await transitionOperation(t, operationId, "reconciling");
        await transitionOperation(t, operationId, "succeeded", { errorCode: null, errorMessage: null });
      } else {
        await transitionOperation(t, operationId, "failed", {
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
        });
      }
      await after?.(t);
      written = await runRecoveryFinish(t, operationId);
      return true;
    });
    confirmRecoveryFinish(written);
    return settled;
  } catch (err) {
    // The work is done and only its record failed: recovery reads what was recorded (R104).
    if (outcome.status === "succeeded" && typeof err === "object" && err !== null) {
      Object.assign(err, { ambiguousOutcome: true });
    }
    throw err;
  }
}

export interface ClaimPendingOutboxFilter {
  readonly includeKinds?: readonly OperationKind[];
  readonly excludeKinds?: readonly OperationKind[];
}

export async function claimPendingOutboxEvents(
  db: HostingPanelDatabase,
  batchSize: number = 10,
  leaseDurationMs: number = DEFAULT_OPERATION_LEASE_DURATION_MS,
  filter?: ClaimPendingOutboxFilter,
) {
  if (filter?.includeKinds && filter.includeKinds.length === 0) {
    return [];
  }

  return db.transaction(async (tx) => {
    const hasOperationKindIn = (kinds: readonly OperationKind[]) =>
      exists(
        tx
          .select({ one: sql`1` })
          .from(operations)
          .where(
            and(
              eq(operations.id, sql`${outboxEvents.payload}->>'operationId'`),
              inArray(operations.kind, [...kinds]),
            ),
          ),
      );

    const conditions = [eq(outboxEvents.status, "pending")];
    if (filter?.includeKinds && filter.includeKinds.length > 0) {
      conditions.push(hasOperationKindIn(filter.includeKinds));
    }
    if (filter?.excludeKinds && filter.excludeKinds.length > 0) {
      conditions.push(not(hasOperationKindIn(filter.excludeKinds)));
    }

    const pending = await tx
      .select()
      .from(outboxEvents)
      .where(and(...conditions))
      .orderBy(asc(outboxEvents.createdAt))
      .limit(batchSize)
      .for("update", { skipLocked: true });

    if (pending.length === 0) {
      return [];
    }

    const now = new Date();
    const claimedIds = pending.map((row) => row.id);

    const updated = await tx
      .update(outboxEvents)
      .set({
        status: "processing",
        lockedAt: now,
      })
      .where(inArray(outboxEvents.id, claimedIds))
      .returning();

    const queuedOpIds: string[] = [];
    for (const row of pending) {
      const payload = row.payload as Record<string, unknown> | null;
      if (payload && typeof payload.operationId === "string" && payload.operationId.length > 0) {
        queuedOpIds.push(payload.operationId);
      }
    }

    if (queuedOpIds.length > 0 && leaseDurationMs > 0) {
      await tx
        .update(operations)
        .set({
          leaseExpiresAt: new Date(now.getTime() + leaseDurationMs),
          updatedAt: now,
        })
        .where(and(inArray(operations.id, queuedOpIds), eq(operations.status, "queued")));
    }

    const byId = new Map(updated.map((row) => [row.id, row]));
    return claimedIds
      .map((id) => byId.get(id))
      .filter((row): row is NonNullable<typeof row> => row !== undefined);
  });
}

interface ImpersonationAudit {
  readonly operatorUserId: string;
  readonly impersonatedUserId: string;
  readonly organizationId: string;
  readonly impersonationId: string;
}

export const requestAudit = new AsyncLocalStorage<{ impersonation?: ImpersonationAudit; recorded?: boolean }>();

/** An impersonated request may proceed only inside its own audit scope. */
export function setImpersonationAudit(visit: ImpersonationAudit): void {
  const scope = requestAudit.getStore();
  if (!scope) throw new Error("Missing request audit scope");
  scope.impersonation = visit;
}

export interface AppendAuditEventInput {
  readonly actorId?: string | null;
  readonly actorType?: AuditActorType;
  readonly organizationId?: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly details?: Record<string, unknown>;
}

const REDACTED_PEM = "[REDACTED_PEM]";
const PEM_BEGIN = "-----BEGIN";
const PEM_END = "-----END";
/** Stored for details that cannot be serialised (circular, BigInt, a throwing toJSON, absurd depth): the row is still written. */
const UNSERIALIZABLE_DETAILS = { detailsDropped: "unserializable" } as const;

/**
 * What PostgreSQL refuses in `jsonb` and `text`: U+0000 (22021), and in `jsonb` also a lone UTF-16 surrogate. Both become
 * U+FFFD, so the row is always written; a valid surrogate pair (an emoji) is kept.
 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const storable = (text: string): string => text.replaceAll("\u0000", "\ufffd").replace(LONE_SURROGATE, "\ufffd");

/**
 * Redacts parsed JSON: a string or an object key that carries a PEM marker becomes `[REDACTED_PEM]` as a whole. In an
 * array (a PEM split into lines) a BEGIN line hides itself and every string up to its END line; a block that is never
 * closed hides the rest of the array. Other values, a lone END line included, are kept.
 */
function redactPemJson(value: unknown): unknown {
  if (typeof value === "string") return value.includes(PEM_BEGIN) ? REDACTED_PEM : storable(value);
  if (Array.isArray(value)) {
    let open = false;
    return value.map((item: unknown) => {
      if (typeof item !== "string") return redactPemJson(item);
      const begins = item.includes(PEM_BEGIN);
      const hidden = open || begins;
      if (begins) open = !item.includes(PEM_END);
      else if (item.includes(PEM_END)) open = false;
      return hidden ? REDACTED_PEM : storable(item);
    });
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key.includes(PEM_BEGIN) ? REDACTED_PEM : storable(key), redactPemJson(nested)]),
    );
  }
  return value;
}

/** What the database will hold: the JSON round trip (class fields, `toJSON`, dates), redacted and storable. Never throws. */
function auditDetailsForStorage(details: Record<string, unknown> | undefined): Record<string, unknown> {
  try {
    const stored = redactPemJson(JSON.parse(JSON.stringify(details ?? {})) as unknown);
    return (stored ?? {}) as Record<string, unknown>;
  } catch {
    return { ...UNSERIALIZABLE_DETAILS };
  }
}

/**
 * The audit trail never keeps a certificate or key and does not drop a row over its content: the details are reduced to the
 * JSON the database would store, every PEM-bearing string or key in it (for example an `X-Request-ID: -----BEGIN` header,
 * free text, a certificate split into lines) is replaced by `[REDACTED_PEM]`, and U+0000 and lone surrogates, which
 * PostgreSQL refuses, become U+FFFD in the details and in the text columns. Callers audit after an auto-committed change,
 * so throwing here would lose the audit and fail a request whose change is already saved. Only a database error (down,
 * constraint) can still reject the row. The outbox payload keeps its fail-closed guard: there the throw rolls the
 * operation back.
 */
export async function appendAuditEvent(
  executor: DatabaseExecutor,
  input: AppendAuditEventInput,
) {
  const details = auditDetailsForStorage(input.details);
  const scope = requestAudit.getStore();
  const actorType = input.actorType ?? "user";
  const visit = actorType === "user" ? scope?.impersonation : undefined;
  const [event] = await executor
    .insert(auditEvents)
    .values({
      id: generatePrefixedId("aud"),
      actorId: visit?.operatorUserId ?? input.actorId ?? null,
      actorType,
      organizationId: visit?.organizationId ?? input.organizationId ?? null,
      action: storable(input.action),
      targetType: storable(input.targetType),
      targetId: input.targetId == null ? null : storable(input.targetId),
      ipAddress: input.ipAddress == null ? null : storable(input.ipAddress),
      userAgent: input.userAgent == null ? null : storable(input.userAgent),
      details: visit ? { ...details, impersonationId: visit.impersonationId, impersonatedUserId: visit.impersonatedUserId } : details,
    })
    .returning();

  if (scope && visit) scope.recorded = true;
  return event;
}

