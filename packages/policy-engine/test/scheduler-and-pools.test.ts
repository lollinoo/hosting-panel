import { describe, expect, it } from "vitest";
import {
  PLATFORM_OPS_ORG_ID,
  SHARED_READINESS_GATE_KEYS,
  type SharedReadinessGateKey,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  evaluateNodePoolAdmission,
  evaluatePoolAllocationQuota,
  scheduleWorkloadReplicas,
  type SchedulerCandidateNode,
} from "../src/index.js";

function makeReadinessReport(
  overrides: Partial<Record<SharedReadinessGateKey, boolean>> = {},
  readyOverride?: boolean,
): SharedReadinessReport {
  const gates = {
    diskQuota: {
      passed: overrides.diskQuota ?? true,
      detail: overrides.diskQuota === false ? "XFS pquota missing" : "XFS pquota active",
      ...(overrides.diskQuota === false ? { remediation: "Mount with pquota" } : {}),
    },
    cgroupV2: {
      passed: overrides.cgroupV2 ?? true,
      detail: overrides.cgroupV2 === false ? "cgroup v1 detected" : "cgroup v2 active",
    },
    usernsAndHardening: {
      passed: overrides.usernsAndHardening ?? true,
      detail: overrides.usernsAndHardening === false ? "userns disabled" : "userns active",
    },
    isolatedNetworks: {
      passed: overrides.isolatedNetworks ?? true,
      detail: overrides.isolatedNetworks === false ? "bridge isolation missing" : "isolated",
    },
    catalogOnlyPolicy: {
      passed: overrides.catalogOnlyPolicy ?? true,
      detail: overrides.catalogOnlyPolicy === false ? "custom compose enabled" : "catalog-only",
    },
  };
  const allPassed = SHARED_READINESS_GATE_KEYS.every((k) => gates[k].passed);
  return {
    ready: readyOverride ?? allPassed,
    checkedAt: "2026-12-17T12:00:00.000Z",
    diskQuotaBackend: overrides.diskQuota === false ? "none" : "xfs-pquota",
    gates,
  };
}

function makeCandidateNode(overrides: Partial<SchedulerCandidateNode> = {}): SchedulerCandidateNode {
  return {
    hostId: "hst_01",
    faultDomainId: "fd_01",
    status: "ready",
    enrollmentStatus: "enrolled",
    nodeRoles: ["worker"],
    sharedReadinessReady: true,
    freeCpuMilli: 4000,
    freeMemoryBytes: 4 * 1024 ** 3,
    freeStorageBytes: 50 * 1024 ** 3,
    ...overrides,
  };
}

describe("@hosting-panel/policy-engine — Node Pool Admission", () => {
  const sharedPool = {
    id: "pool_shared",
    isolationPolicy: "shared" as const,
    dedicatedOrganizationId: null,
    status: "active" as const,
  };

  const dedicatedPool = {
    id: "pool_ded_acme",
    isolationPolicy: "dedicated" as const,
    dedicatedOrganizationId: "org_acme",
    status: "active" as const,
  };

  it("rejects non-ready or revoked hosts with HOST_POLICY_DENIED", () => {
    const maint = evaluateNodePoolAdmission({
      pool: dedicatedPool,
      host: { status: "maintenance", enrollmentStatus: "enrolled" },
    });
    expect(maint.allowed).toBe(false);
    expect(maint.errorCode).toBe("HOST_POLICY_DENIED");

    const revoked = evaluateNodePoolAdmission({
      pool: dedicatedPool,
      host: { status: "ready", enrollmentStatus: "revoked" },
    });
    expect(revoked.allowed).toBe(false);
    expect(revoked.errorCode).toBe("HOST_POLICY_DENIED");

    const disabledPool = evaluateNodePoolAdmission({
      pool: { ...dedicatedPool, status: "disabled" },
      host: { status: "ready", enrollmentStatus: "enrolled" },
    });
    expect(disabledPool.allowed).toBe(false);
    expect(disabledPool.errorCode).toBe("HOST_POLICY_DENIED");
  });

  it("gates shared pool admission with SHARED_MODE_GATED when readiness is missing or any gate fails", () => {
    const missing = evaluateNodePoolAdmission({
      pool: sharedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      sharedReadiness: null,
    });
    expect(missing.allowed).toBe(false);
    expect(missing.errorCode).toBe("SHARED_MODE_GATED");
    expect(missing.failedGates).toEqual([...SHARED_READINESS_GATE_KEYS]);

    for (const gateKey of SHARED_READINESS_GATE_KEYS) {
      const failedOne = evaluateNodePoolAdmission({
        pool: sharedPool,
        host: { status: "ready", enrollmentStatus: "enrolled" },
        sharedReadiness: makeReadinessReport({ [gateKey]: false }),
      });
      expect(failedOne.allowed).toBe(false);
      expect(failedOne.errorCode).toBe("SHARED_MODE_GATED");
      expect(failedOne.failedGates).toEqual([gateKey]);
    }

    const inconsistentReadyFalse = evaluateNodePoolAdmission({
      pool: sharedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      sharedReadiness: makeReadinessReport({}, false),
    });
    expect(inconsistentReadyFalse.allowed).toBe(false);
    expect(inconsistentReadyFalse.errorCode).toBe("SHARED_MODE_GATED");

    const passed = evaluateNodePoolAdmission({
      pool: sharedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      sharedReadiness: makeReadinessReport(),
    });
    expect(passed.allowed).toBe(true);
    expect(passed.errorCode).toBeNull();
  });

  it("enforces single-tenant binding on dedicated pools with DEDICATED_HOST_OCCUPIED", () => {
    const sameOrg = evaluateNodePoolAdmission({
      pool: dedicatedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      existingPoolDedicatedOrgId: "org_acme",
    });
    expect(sameOrg.allowed).toBe(true);

    const conflictingExisting = evaluateNodePoolAdmission({
      pool: dedicatedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      existingPoolDedicatedOrgId: "org_beta",
    });
    expect(conflictingExisting.allowed).toBe(false);
    expect(conflictingExisting.errorCode).toBe("DEDICATED_HOST_OCCUPIED");

    const conflictingTarget = evaluateNodePoolAdmission({
      pool: dedicatedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      organizationId: "org_beta",
    });
    expect(conflictingTarget.allowed).toBe(false);
    expect(conflictingTarget.errorCode).toBe("DEDICATED_HOST_OCCUPIED");

    const platformOps = evaluateNodePoolAdmission({
      pool: dedicatedPool,
      host: { status: "ready", enrollmentStatus: "enrolled" },
      organizationId: PLATFORM_OPS_ORG_ID,
    });
    expect(platformOps.allowed).toBe(true);
  });
});

describe("@hosting-panel/policy-engine — Pool Allocation Quota", () => {
  const baseAllocation = {
    status: "active" as const,
    maxWorkloads: 5,
    maxReplicas: 10,
    maxCpuMilli: 4000,
    maxMemoryBytes: 4 * 1024 ** 3,
    maxStorageBytes: 50 * 1024 ** 3,
    usedWorkloads: 1,
    usedReplicas: 2,
    usedCpuMilli: 1000,
    usedMemoryBytes: 1 * 1024 ** 3,
    usedStorageBytes: 10 * 1024 ** 3,
  };

  it("computes multi-replica quota totals and admits demand within limits", () => {
    const res = evaluatePoolAllocationQuota({
      allocation: baseAllocation,
      demand: {
        workloads: 1,
        replicas: 3,
        perReplicaCpuMilli: 500,
        perReplicaMemoryBytes: 512 * 1024 ** 2,
        perReplicaStorageBytes: 5 * 1024 ** 3,
      },
    });
    expect(res).toEqual({
      allowed: true,
      totals: {
        workloads: 1,
        replicas: 3,
        cpuMilli: 1500,
        memoryBytes: 3 * 512 * 1024 ** 2,
        storageBytes: 15 * 1024 ** 3,
      },
    });
  });

  it("rejects each exceeded resource dimension with QUOTA_EXCEEDED", () => {
    const cpuExceeded = evaluatePoolAllocationQuota({
      allocation: baseAllocation,
      demand: {
        workloads: 1,
        replicas: 4,
        perReplicaCpuMilli: 1000, // 4000 + 1000 > 4000
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 1024 ** 3,
      },
    });
    expect(cpuExceeded.allowed).toBe(false);
    if (!cpuExceeded.allowed) {
      expect(cpuExceeded.errorCode).toBe("QUOTA_EXCEEDED");
      expect(cpuExceeded.exceededResource).toBe("cpuMilli");
    }

    const memExceeded = evaluatePoolAllocationQuota({
      allocation: baseAllocation,
      demand: {
        workloads: 1,
        replicas: 4,
        perReplicaCpuMilli: 250,
        perReplicaMemoryBytes: 1024 ** 3, // 4G + 1G > 4G
        perReplicaStorageBytes: 0,
      },
    });
    expect(memExceeded.allowed).toBe(false);
    if (!memExceeded.allowed) {
      expect(memExceeded.errorCode).toBe("QUOTA_EXCEEDED");
      expect(memExceeded.exceededResource).toBe("memoryBytes");
    }

    const storageExceeded = evaluatePoolAllocationQuota({
      allocation: baseAllocation,
      demand: {
        workloads: 1,
        replicas: 3,
        perReplicaCpuMilli: 250,
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 20 * 1024 ** 3, // 60G + 10G > 50G
      },
    });
    expect(storageExceeded.allowed).toBe(false);
    if (!storageExceeded.allowed) {
      expect(storageExceeded.errorCode).toBe("QUOTA_EXCEEDED");
      expect(storageExceeded.exceededResource).toBe("storageBytes");
    }

    const replicasExceeded = evaluatePoolAllocationQuota({
      allocation: baseAllocation,
      demand: {
        workloads: 1,
        replicas: 9, // 2 + 9 > 10
        perReplicaCpuMilli: 100,
        perReplicaMemoryBytes: 64 * 1024 ** 2,
        perReplicaStorageBytes: 0,
      },
    });
    expect(replicasExceeded.allowed).toBe(false);
    if (!replicasExceeded.allowed) {
      expect(replicasExceeded.errorCode).toBe("QUOTA_EXCEEDED");
      expect(replicasExceeded.exceededResource).toBe("replicas");
    }

    const workloadsExceeded = evaluatePoolAllocationQuota({
      allocation: { ...baseAllocation, usedWorkloads: 5 },
      demand: {
        workloads: 1,
        replicas: 1,
        perReplicaCpuMilli: 100,
        perReplicaMemoryBytes: 64 * 1024 ** 2,
        perReplicaStorageBytes: 0,
      },
    });
    expect(workloadsExceeded.allowed).toBe(false);
    if (!workloadsExceeded.allowed) {
      expect(workloadsExceeded.errorCode).toBe("QUOTA_EXCEEDED");
      expect(workloadsExceeded.exceededResource).toBe("workloads");
    }
  });

  it("enforces optional tenantGlobalCap even when pool allocation has room", () => {
    const res = evaluatePoolAllocationQuota({
      allocation: baseAllocation,
      demand: {
        workloads: 1,
        replicas: 2,
        perReplicaCpuMilli: 1000,
        perReplicaMemoryBytes: 512 * 1024 ** 2,
        perReplicaStorageBytes: 1024 ** 3,
      },
      tenantGlobalCap: {
        maxCpuMilli: 5000,
        usedCpuMilli: 3500, // 3500 + 2000 = 5500 > 5000
      },
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.errorCode).toBe("QUOTA_EXCEEDED");
      expect(res.exceededResource).toBe("cpuMilli");
    }
  });
});

describe("@hosting-panel/policy-engine — Multi-Node Scheduler", () => {
  it("maximizes Fault Domain anti-affinity across 3 Fault Domains", () => {
    const nodes: SchedulerCandidateNode[] = [
      makeCandidateNode({ hostId: "hst_a1", faultDomainId: "fd_1", freeCpuMilli: 8000 }),
      makeCandidateNode({ hostId: "hst_a2", faultDomainId: "fd_1", freeCpuMilli: 8000 }),
      makeCandidateNode({ hostId: "hst_b1", faultDomainId: "fd_2", freeCpuMilli: 4000 }),
      makeCandidateNode({ hostId: "hst_c1", faultDomainId: "fd_3", freeCpuMilli: 4000 }),
    ];

    const res = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes,
      request: {
        replicas: 3,
        perReplicaCpuMilli: 1000,
        perReplicaMemoryBytes: 512 * 1024 ** 2,
        perReplicaStorageBytes: 1024 ** 3,
      },
    });

    expect(res.scheduled).toBe(true);
    expect(res.distinctFaultDomains).toBe(3);
    expect(res.distinctNodes).toBe(3);
    expect(res.placements.map((p) => p.faultDomainId).sort()).toEqual(["fd_1", "fd_2", "fd_3"]);
  });

  it("subtracts capacity across replicas in the same plan and falls back to unoccupied nodes", () => {
    // hst_1 has room for only 1 replica (1000m CPU), hst_2 has room for 2 replicas (2500m CPU)
    const nodes: SchedulerCandidateNode[] = [
      makeCandidateNode({ hostId: "hst_1", faultDomainId: "fd_1", freeCpuMilli: 1000 }),
      makeCandidateNode({ hostId: "hst_2", faultDomainId: "fd_1", freeCpuMilli: 2500 }),
    ];

    const res = scheduleWorkloadReplicas({
      poolIsolationPolicy: "dedicated",
      nodes,
      request: {
        replicas: 3,
        perReplicaCpuMilli: 1000,
        perReplicaMemoryBytes: 512 * 1024 ** 2,
        perReplicaStorageBytes: 1024 ** 3,
      },
    });

    expect(res.scheduled).toBe(true);
    expect(res.distinctNodes).toBe(2);
    expect(res.placements.filter((p) => p.hostId === "hst_1")).toHaveLength(1);
    expect(res.placements.filter((p) => p.hostId === "hst_2")).toHaveLength(2);
  });

  it("breaks ties deterministically via headroom ratio and hostId.localeCompare", () => {
    const nodes: SchedulerCandidateNode[] = [
      makeCandidateNode({ hostId: "hst_03", faultDomainId: "fd_1", freeCpuMilli: 4000 }),
      makeCandidateNode({ hostId: "hst_01", faultDomainId: "fd_1", freeCpuMilli: 4000 }),
      makeCandidateNode({ hostId: "hst_02", faultDomainId: "fd_1", freeCpuMilli: 6000 }),
    ];

    const res = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes,
      request: {
        replicas: 3,
        perReplicaCpuMilli: 1000,
        perReplicaMemoryBytes: 512 * 1024 ** 2,
        perReplicaStorageBytes: 0,
      },
    });

    expect(res.scheduled).toBe(true);
    // Replica 0: highest headroom -> hst_02
    // Replica 1: tie between hst_01 and hst_03 (both unoccupied node, 4x CPU) -> hst_01 via localeCompare
    // Replica 2: remaining unoccupied node -> hst_03
    expect(res.placements.map((p) => p.hostId)).toEqual(["hst_02", "hst_01", "hst_03"]);
  });

  it("filters out unready, revoked, non-worker, and non-shared-ready nodes in shared pools", () => {
    const nodes: SchedulerCandidateNode[] = [
      makeCandidateNode({ hostId: "hst_maint", status: "maintenance" }),
      makeCandidateNode({ hostId: "hst_revoked", enrollmentStatus: "revoked" }),
      makeCandidateNode({ hostId: "hst_edge_only", nodeRoles: ["edge"] }),
      makeCandidateNode({ hostId: "hst_unready_shared", sharedReadinessReady: false }),
      makeCandidateNode({ hostId: "hst_valid", sharedReadinessReady: true }),
    ];

    const sharedRes = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes,
      request: {
        replicas: 1,
        perReplicaCpuMilli: 500,
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 0,
      },
    });
    expect(sharedRes.scheduled).toBe(true);
    expect(sharedRes.placements[0]?.hostId).toBe("hst_valid");

    // In dedicated mode, sharedReadinessReady=false is still eligible
    const dedRes = scheduleWorkloadReplicas({
      poolIsolationPolicy: "dedicated",
      nodes: [makeCandidateNode({ hostId: "hst_ded_ok", sharedReadinessReady: false })],
      request: {
        replicas: 1,
        perReplicaCpuMilli: 500,
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 0,
      },
    });
    expect(dedRes.scheduled).toBe(true);
  });

  it("refuses with QUOTA_EXCEEDED when distinct FDs, distinct nodes, or capacity are insufficient", () => {
    const twoFdNodes: SchedulerCandidateNode[] = [
      makeCandidateNode({ hostId: "hst_1", faultDomainId: "fd_1", freeCpuMilli: 8000 }),
      makeCandidateNode({ hostId: "hst_2", faultDomainId: "fd_2", freeCpuMilli: 8000 }),
    ];

    const fdFail = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes: twoFdNodes,
      request: {
        replicas: 3,
        perReplicaCpuMilli: 500,
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 0,
        requireDistinctFaultDomains: true,
      },
    });
    expect(fdFail.scheduled).toBe(false);
    expect(fdFail.errorCode).toBe("QUOTA_EXCEEDED");
    expect(fdFail.reason).toContain("fault domains");

    const nodeFail = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes: twoFdNodes,
      request: {
        replicas: 3,
        perReplicaCpuMilli: 500,
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 0,
        requireDistinctNodes: true,
      },
    });
    expect(nodeFail.scheduled).toBe(false);
    expect(nodeFail.errorCode).toBe("QUOTA_EXCEEDED");
    expect(nodeFail.reason).toContain("distinct nodes");

    const capacityFail = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes: [makeCandidateNode({ hostId: "hst_small", freeCpuMilli: 1500 })],
      request: {
        replicas: 2,
        perReplicaCpuMilli: 1000,
        perReplicaMemoryBytes: 256 * 1024 ** 2,
        perReplicaStorageBytes: 0,
      },
    });
    expect(capacityFail.scheduled).toBe(false);
    expect(capacityFail.errorCode).toBe("QUOTA_EXCEEDED");
  });
});
