import type {
  ErrorCode,
  HostStatus,
  NodeRole,
  PoolIsolationPolicy,
  SchedulePreviewRequest,
  ScheduledReplicaPlacement,
} from "@hosting-panel/contracts";

export interface SchedulerCandidateNode {
  readonly hostId: string;
  readonly faultDomainId: string | null;
  readonly status: HostStatus;
  readonly enrollmentStatus: "pending" | "enrolled" | "revoked";
  readonly nodeRoles: readonly NodeRole[];
  readonly sharedReadinessReady: boolean;
  readonly freeCpuMilli: number;
  readonly freeMemoryBytes: number;
  readonly freeStorageBytes: number;
}

export interface ScheduleWorkloadReplicasInput {
  readonly poolIsolationPolicy: PoolIsolationPolicy;
  readonly nodes: readonly SchedulerCandidateNode[];
  readonly request: SchedulePreviewRequest;
}

export interface ScheduleWorkloadReplicasResult {
  readonly scheduled: boolean;
  readonly placements: ScheduledReplicaPlacement[];
  readonly distinctFaultDomains: number;
  readonly distinctNodes: number;
  readonly errorCode?: ErrorCode | null;
  readonly reason?: string | null;
}

interface MutableCandidateState {
  readonly hostId: string;
  readonly faultDomainId: string | null;
  remainingCpuMilli: number;
  remainingMemoryBytes: number;
  remainingStorageBytes: number;
}

function isEligibleNode(
  node: SchedulerCandidateNode,
  poolIsolationPolicy: PoolIsolationPolicy,
): boolean {
  if (node.status !== "ready") {
    return false;
  }
  if (node.enrollmentStatus !== "enrolled") {
    return false;
  }
  if (!node.nodeRoles.includes("worker")) {
    return false;
  }
  if (poolIsolationPolicy === "shared" && node.sharedReadinessReady !== true) {
    return false;
  }
  return true;
}

function computeMinHeadroomRatio(
  candidate: MutableCandidateState,
  reqCpuMilli: number,
  reqMemoryBytes: number,
): number {
  return Math.min(
    candidate.remainingCpuMilli / reqCpuMilli,
    candidate.remainingMemoryBytes / reqMemoryBytes,
  );
}

export function scheduleWorkloadReplicas(
  input: ScheduleWorkloadReplicasInput,
): ScheduleWorkloadReplicasResult {
  const { poolIsolationPolicy, nodes, request } = input;

  if (
    !Number.isInteger(request.replicas) ||
    request.replicas < 1 ||
    !Number.isInteger(request.perReplicaCpuMilli) ||
    request.perReplicaCpuMilli <= 0 ||
    !Number.isInteger(request.perReplicaMemoryBytes) ||
    request.perReplicaMemoryBytes <= 0 ||
    !Number.isInteger(request.perReplicaStorageBytes) ||
    request.perReplicaStorageBytes < 0
  ) {
    return {
      scheduled: false,
      placements: [],
      distinctFaultDomains: 0,
      distinctNodes: 0,
      errorCode: "VALIDATION_ERROR",
      reason: "Invalid replica scheduling demand parameters",
    };
  }

  const eligible: MutableCandidateState[] = nodes
    .filter((node) => isEligibleNode(node, poolIsolationPolicy))
    .map((node) => ({
      hostId: node.hostId,
      faultDomainId: node.faultDomainId,
      remainingCpuMilli: Math.max(0, node.freeCpuMilli),
      remainingMemoryBytes: Math.max(0, node.freeMemoryBytes),
      remainingStorageBytes: Math.max(0, node.freeStorageBytes),
    }));

  if (eligible.length === 0) {
    return {
      scheduled: false,
      placements: [],
      distinctFaultDomains: 0,
      distinctNodes: 0,
      errorCode: "QUOTA_EXCEEDED",
      reason:
        poolIsolationPolicy === "shared"
          ? "No ready, enrolled, shared-ready worker nodes available in pool"
          : "No ready, enrolled worker nodes available in pool",
    };
  }

  const placements: ScheduledReplicaPlacement[] = [];
  const usedFaultDomains = new Set<string>();
  const usedNodes = new Set<string>();

  for (let replicaIndex = 0; replicaIndex < request.replicas; replicaIndex += 1) {
    const fitting = eligible.filter(
      (candidate) =>
        candidate.remainingCpuMilli >= request.perReplicaCpuMilli &&
        candidate.remainingMemoryBytes >= request.perReplicaMemoryBytes &&
        candidate.remainingStorageBytes >= request.perReplicaStorageBytes,
    );

    if (fitting.length === 0) {
      return {
        scheduled: false,
        placements: [],
        distinctFaultDomains: 0,
        distinctNodes: 0,
        errorCode: "QUOTA_EXCEEDED",
        reason: `Insufficient node capacity to place replica ${replicaIndex + 1} of ${request.replicas}`,
      };
    }

    let pool = fitting;

    if (request.requireDistinctFaultDomains) {
      pool = pool.filter(
        (candidate) =>
          candidate.faultDomainId !== null && !usedFaultDomains.has(candidate.faultDomainId),
      );
      if (pool.length === 0) {
        return {
          scheduled: false,
          placements: [],
          distinctFaultDomains: 0,
          distinctNodes: 0,
          errorCode: "QUOTA_EXCEEDED",
          reason: `Insufficient distinct fault domains to place ${request.replicas} replicas`,
        };
      }
    }

    if (request.requireDistinctNodes) {
      pool = pool.filter((candidate) => !usedNodes.has(candidate.hostId));
      if (pool.length === 0) {
        return {
          scheduled: false,
          placements: [],
          distinctFaultDomains: 0,
          distinctNodes: 0,
          errorCode: "QUOTA_EXCEEDED",
          reason: `Insufficient distinct nodes to place ${request.replicas} replicas`,
        };
      }
    }

    const sorted = [...pool].sort((a, b) => {
      const aUnoccupiedFd = a.faultDomainId !== null && !usedFaultDomains.has(a.faultDomainId);
      const bUnoccupiedFd = b.faultDomainId !== null && !usedFaultDomains.has(b.faultDomainId);
      if (aUnoccupiedFd !== bUnoccupiedFd) {
        return aUnoccupiedFd ? -1 : 1;
      }

      const aUnoccupiedNode = !usedNodes.has(a.hostId);
      const bUnoccupiedNode = !usedNodes.has(b.hostId);
      if (aUnoccupiedNode !== bUnoccupiedNode) {
        return aUnoccupiedNode ? -1 : 1;
      }

      const aHeadroom = computeMinHeadroomRatio(
        a,
        request.perReplicaCpuMilli,
        request.perReplicaMemoryBytes,
      );
      const bHeadroom = computeMinHeadroomRatio(
        b,
        request.perReplicaCpuMilli,
        request.perReplicaMemoryBytes,
      );
      if (bHeadroom !== aHeadroom) {
        return bHeadroom - aHeadroom;
      }

      return a.hostId.localeCompare(b.hostId);
    });

    const chosen = sorted[0]!;
    chosen.remainingCpuMilli -= request.perReplicaCpuMilli;
    chosen.remainingMemoryBytes -= request.perReplicaMemoryBytes;
    chosen.remainingStorageBytes -= request.perReplicaStorageBytes;
    usedNodes.add(chosen.hostId);
    if (chosen.faultDomainId !== null) {
      usedFaultDomains.add(chosen.faultDomainId);
    }

    placements.push({
      replicaIndex,
      hostId: chosen.hostId,
      faultDomainId: chosen.faultDomainId,
    });
  }

  return {
    scheduled: true,
    placements,
    distinctFaultDomains: usedFaultDomains.size,
    distinctNodes: usedNodes.size,
  };
}
