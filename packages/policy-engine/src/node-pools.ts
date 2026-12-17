import {
  PLATFORM_OPS_ORG_ID,
  SHARED_READINESS_GATE_KEYS,
  type ErrorCode,
  type HostStatus,
  type NodePoolStatus,
  type PoolAllocationStatus,
  type PoolIsolationPolicy,
  type SharedReadinessGateKey,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";

export interface NodePoolAdmissionPool {
  readonly id?: string;
  readonly isolationPolicy: PoolIsolationPolicy;
  readonly dedicatedOrganizationId: string | null;
  readonly status?: NodePoolStatus;
}

export interface NodePoolAdmissionHost {
  readonly id?: string;
  readonly status: HostStatus;
  readonly enrollmentStatus?: "pending" | "enrolled" | "revoked";
}

export interface EvaluateNodePoolAdmissionInput {
  readonly pool: NodePoolAdmissionPool;
  readonly host: NodePoolAdmissionHost;
  readonly sharedReadiness?: SharedReadinessReport | null;
  readonly existingPoolDedicatedOrgId?: string | null;
  readonly organizationId?: string | null;
  readonly requestOrganizationId?: string | null;
}

export interface NodePoolAdmissionResult {
  readonly allowed: boolean;
  readonly errorCode: ErrorCode | null;
  readonly reason: string;
  readonly failedGates?: readonly SharedReadinessGateKey[];
}

export function evaluateNodePoolAdmission(
  input: EvaluateNodePoolAdmissionInput,
): NodePoolAdmissionResult {
  const { pool, host, sharedReadiness, existingPoolDedicatedOrgId } = input;

  if (pool.status !== undefined && pool.status !== "active") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: `Node pool status '${pool.status}' is not active for admission`,
    };
  }

  if (host.status !== "ready") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: `Node status '${host.status}' is not ready for pool admission`,
    };
  }

  if (host.enrollmentStatus === "revoked") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: "Revoked node cannot be admitted into a node pool",
    };
  }

  if (pool.isolationPolicy === "shared") {
    if (!sharedReadiness) {
      return {
        allowed: false,
        errorCode: "SHARED_MODE_GATED",
        reason: "Shared node pool admission requires a verified shared-readiness report",
        failedGates: [...SHARED_READINESS_GATE_KEYS],
      };
    }

    const failedGates = SHARED_READINESS_GATE_KEYS.filter(
      (gateKey) => sharedReadiness.gates?.[gateKey]?.passed !== true,
    );

    if (failedGates.length > 0 || sharedReadiness.ready !== true) {
      return {
        allowed: false,
        errorCode: "SHARED_MODE_GATED",
        reason:
          failedGates.length > 0
            ? `Shared mode gated; failing readiness gates: ${failedGates.join(", ")}`
            : "Shared mode gated; shared readiness report is marked not ready",
        failedGates,
      };
    }
  }

  if (pool.isolationPolicy === "dedicated") {
    const boundOrgId = pool.dedicatedOrganizationId ?? null;
    const existingOrgId = existingPoolDedicatedOrgId ?? null;
    const targetOrgId = input.organizationId ?? input.requestOrganizationId ?? null;

    if (boundOrgId && boundOrgId !== PLATFORM_OPS_ORG_ID) {
      if (existingOrgId && existingOrgId !== PLATFORM_OPS_ORG_ID && existingOrgId !== boundOrgId) {
        return {
          allowed: false,
          errorCode: "DEDICATED_HOST_OCCUPIED",
          reason: `Dedicated node pool is bound to organization '${boundOrgId}' and cannot mix with '${existingOrgId}'`,
        };
      }
      if (targetOrgId && targetOrgId !== PLATFORM_OPS_ORG_ID && targetOrgId !== boundOrgId) {
        return {
          allowed: false,
          errorCode: "DEDICATED_HOST_OCCUPIED",
          reason: `Dedicated node pool is already bound to organization '${boundOrgId}'`,
        };
      }
    } else if (
      existingOrgId &&
      existingOrgId !== PLATFORM_OPS_ORG_ID &&
      targetOrgId &&
      targetOrgId !== PLATFORM_OPS_ORG_ID &&
      targetOrgId !== existingOrgId
    ) {
      return {
        allowed: false,
        errorCode: "DEDICATED_HOST_OCCUPIED",
        reason: `Dedicated node pool is already occupied by organization '${existingOrgId}'`,
      };
    }
  }

  return {
    allowed: true,
    errorCode: null,
    reason: "ADMITTED",
    failedGates: [],
  };
}

export type PoolQuotaExceededResource =
  | "workloads"
  | "replicas"
  | "cpuMilli"
  | "memoryBytes"
  | "storageBytes";

export interface PoolAllocationQuotaSnapshot {
  readonly status?: PoolAllocationStatus;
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
}

export interface PoolAllocationQuotaDemand {
  readonly workloads?: number;
  readonly replicas: number;
  readonly perReplicaCpuMilli: number;
  readonly perReplicaMemoryBytes: number;
  readonly perReplicaStorageBytes: number;
}

export interface TenantGlobalQuotaCap {
  readonly maxWorkloads?: number | null;
  readonly usedWorkloads?: number;
  readonly maxReplicas?: number | null;
  readonly usedReplicas?: number;
  readonly maxCpuMilli?: number | null;
  readonly usedCpuMilli?: number;
  readonly maxMemoryBytes?: number | null;
  readonly usedMemoryBytes?: number;
  readonly maxStorageBytes?: number | null;
  readonly usedStorageBytes?: number;
}

export interface EvaluatePoolAllocationQuotaInput {
  readonly allocation: PoolAllocationQuotaSnapshot;
  readonly demand: PoolAllocationQuotaDemand;
  readonly tenantGlobalCap?: TenantGlobalQuotaCap;
}

export interface PoolAllocationQuotaTotals {
  readonly workloads: number;
  readonly replicas: number;
  readonly cpuMilli: number;
  readonly memoryBytes: number;
  readonly storageBytes: number;
}

export type PoolAllocationQuotaResult =
  | {
      readonly allowed: true;
      readonly errorCode?: null;
      readonly totals: PoolAllocationQuotaTotals;
    }
  | {
      readonly allowed: false;
      readonly errorCode: ErrorCode;
      readonly exceededResource?: PoolQuotaExceededResource;
      readonly reason: string;
    };

function isFiniteNonNegativeInt(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

export function evaluatePoolAllocationQuota(
  input: EvaluatePoolAllocationQuotaInput,
): PoolAllocationQuotaResult {
  const { allocation, demand, tenantGlobalCap } = input;
  const demandWorkloads = demand.workloads ?? 0;

  if (
    !isFiniteNonNegativeInt(demandWorkloads) ||
    !isFiniteNonNegativeInt(demand.replicas) ||
    !isFiniteNonNegativeInt(demand.perReplicaCpuMilli) ||
    !isFiniteNonNegativeInt(demand.perReplicaMemoryBytes) ||
    !isFiniteNonNegativeInt(demand.perReplicaStorageBytes)
  ) {
    return {
      allowed: false,
      errorCode: "VALIDATION_ERROR",
      reason: "Pool allocation demand values must be non-negative integers",
    };
  }

  if (allocation.status === "suspended") {
    return {
      allowed: false,
      errorCode: "ORGANIZATION_SUSPENDED",
      reason: "Pool allocation is suspended",
    };
  }
  if (allocation.status === "released") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: "Pool allocation has been released",
    };
  }

  const totalCpu = demand.replicas * demand.perReplicaCpuMilli;
  const totalMem = demand.replicas * demand.perReplicaMemoryBytes;
  const totalStorage = demand.replicas * demand.perReplicaStorageBytes;

  const availWorkloads = allocation.maxWorkloads - allocation.usedWorkloads;
  if (demandWorkloads > 0 && demandWorkloads > availWorkloads) {
    return {
      allowed: false,
      errorCode: "QUOTA_EXCEEDED",
      exceededResource: "workloads",
      reason: `Pool allocation workloads quota exceeded: requested ${demandWorkloads}, available ${Math.max(0, availWorkloads)} (used ${allocation.usedWorkloads} of ${allocation.maxWorkloads})`,
    };
  }

  const availReplicas = allocation.maxReplicas - allocation.usedReplicas;
  if (demand.replicas > 0 && demand.replicas > availReplicas) {
    return {
      allowed: false,
      errorCode: "QUOTA_EXCEEDED",
      exceededResource: "replicas",
      reason: `Pool allocation replicas quota exceeded: requested ${demand.replicas}, available ${Math.max(0, availReplicas)} (used ${allocation.usedReplicas} of ${allocation.maxReplicas})`,
    };
  }

  const availCpu = allocation.maxCpuMilli - allocation.usedCpuMilli;
  if (totalCpu > 0 && totalCpu > availCpu) {
    return {
      allowed: false,
      errorCode: "QUOTA_EXCEEDED",
      exceededResource: "cpuMilli",
      reason: `Pool allocation CPU quota exceeded: requested ${totalCpu}m, available ${Math.max(0, availCpu)}m (used ${allocation.usedCpuMilli}m of ${allocation.maxCpuMilli}m)`,
    };
  }

  const availMem = allocation.maxMemoryBytes - allocation.usedMemoryBytes;
  if (totalMem > 0 && totalMem > availMem) {
    return {
      allowed: false,
      errorCode: "QUOTA_EXCEEDED",
      exceededResource: "memoryBytes",
      reason: `Pool allocation memory quota exceeded: requested ${totalMem}B, available ${Math.max(0, availMem)}B (used ${allocation.usedMemoryBytes}B of ${allocation.maxMemoryBytes}B)`,
    };
  }

  const availStorage = allocation.maxStorageBytes - allocation.usedStorageBytes;
  if (totalStorage > 0 && totalStorage > availStorage) {
    return {
      allowed: false,
      errorCode: "QUOTA_EXCEEDED",
      exceededResource: "storageBytes",
      reason: `Pool allocation storage quota exceeded: requested ${totalStorage}B, available ${Math.max(0, availStorage)}B (used ${allocation.usedStorageBytes}B of ${allocation.maxStorageBytes}B)`,
    };
  }

  if (tenantGlobalCap) {
    if (
      typeof tenantGlobalCap.maxWorkloads === "number" &&
      demandWorkloads > 0 &&
      demandWorkloads > tenantGlobalCap.maxWorkloads - (tenantGlobalCap.usedWorkloads ?? 0)
    ) {
      return {
        allowed: false,
        errorCode: "QUOTA_EXCEEDED",
        exceededResource: "workloads",
        reason: `Tenant global workloads cap exceeded: requested ${demandWorkloads}, used ${tenantGlobalCap.usedWorkloads ?? 0}, max ${tenantGlobalCap.maxWorkloads}`,
      };
    }

    if (
      typeof tenantGlobalCap.maxReplicas === "number" &&
      demand.replicas > 0 &&
      demand.replicas > tenantGlobalCap.maxReplicas - (tenantGlobalCap.usedReplicas ?? 0)
    ) {
      return {
        allowed: false,
        errorCode: "QUOTA_EXCEEDED",
        exceededResource: "replicas",
        reason: `Tenant global replicas cap exceeded: requested ${demand.replicas}, used ${tenantGlobalCap.usedReplicas ?? 0}, max ${tenantGlobalCap.maxReplicas}`,
      };
    }

    if (
      typeof tenantGlobalCap.maxCpuMilli === "number" &&
      totalCpu > 0 &&
      totalCpu > tenantGlobalCap.maxCpuMilli - (tenantGlobalCap.usedCpuMilli ?? 0)
    ) {
      return {
        allowed: false,
        errorCode: "QUOTA_EXCEEDED",
        exceededResource: "cpuMilli",
        reason: `Tenant global CPU cap exceeded: requested ${totalCpu}m, used ${tenantGlobalCap.usedCpuMilli ?? 0}m, max ${tenantGlobalCap.maxCpuMilli}m`,
      };
    }

    if (
      typeof tenantGlobalCap.maxMemoryBytes === "number" &&
      totalMem > 0 &&
      totalMem > tenantGlobalCap.maxMemoryBytes - (tenantGlobalCap.usedMemoryBytes ?? 0)
    ) {
      return {
        allowed: false,
        errorCode: "QUOTA_EXCEEDED",
        exceededResource: "memoryBytes",
        reason: `Tenant global memory cap exceeded: requested ${totalMem}B, used ${tenantGlobalCap.usedMemoryBytes ?? 0}B, max ${tenantGlobalCap.maxMemoryBytes}B`,
      };
    }

    if (
      typeof tenantGlobalCap.maxStorageBytes === "number" &&
      totalStorage > 0 &&
      totalStorage > tenantGlobalCap.maxStorageBytes - (tenantGlobalCap.usedStorageBytes ?? 0)
    ) {
      return {
        allowed: false,
        errorCode: "QUOTA_EXCEEDED",
        exceededResource: "storageBytes",
        reason: `Tenant global storage cap exceeded: requested ${totalStorage}B, used ${tenantGlobalCap.usedStorageBytes ?? 0}B, max ${tenantGlobalCap.maxStorageBytes}B`,
      };
    }
  }

  return {
    allowed: true,
    totals: {
      workloads: demandWorkloads,
      replicas: demand.replicas,
      cpuMilli: totalCpu,
      memoryBytes: totalMem,
      storageBytes: totalStorage,
    },
  };
}
