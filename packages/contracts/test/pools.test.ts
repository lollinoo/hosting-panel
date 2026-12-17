import { describe, expect, it } from "vitest";
import {
  AssignNodeToPoolRequestSchema,
  CreateNodePoolRequestSchema,
  CreatePoolAllocationRequestSchema,
  DISK_QUOTA_BACKENDS,
  DiskQuotaBackendSchema,
  HostDtoSchema,
  NODE_POOL_STATUSES,
  NodePoolDtoSchema,
  NodePoolStatusSchema,
  POOL_ALLOCATION_STATUSES,
  POOL_ISOLATION_POLICIES,
  PoolAllocationDtoSchema,
  PoolAllocationStatusSchema,
  PoolIsolationPolicySchema,
  SHARED_READINESS_GATE_KEYS,
  SchedulePreviewRequestSchema,
  SchedulePreviewResponseSchema,
  ScheduledReplicaPlacementSchema,
  SharedReadinessGateSchema,
  SharedReadinessReportSchema,
  SharedReadinessReportWireSchema,
  findForbiddenPublicDtoKeys,
} from "../src/index.js";

const SAMPLE_TS = "2026-12-17T12:00:00.000Z";

function makePassingReadiness() {
  return {
    ready: true,
    checkedAt: SAMPLE_TS,
    diskQuotaBackend: "xfs-pquota" as const,
    gates: {
      diskQuota: { passed: true, detail: "XFS project quotas active on /var/lib/docker" },
      cgroupV2: { passed: true, detail: "cgroup v2 unified hierarchy mounted" },
      usernsAndHardening: { passed: true, detail: "userns-remap and seccomp active" },
      isolatedNetworks: { passed: true, detail: "nftables tenant bridge isolation active" },
      catalogOnlyPolicy: { passed: true, detail: "Custom compose disabled on shared pool" },
    },
  };
}

describe("@hosting-panel/contracts — Node Pools, Shared Readiness & Scheduling", () => {
  it("exports canonical pool enums and schemas", () => {
    expect(POOL_ISOLATION_POLICIES).toEqual(["dedicated", "shared"]);
    expect(NODE_POOL_STATUSES).toEqual(["active", "draining", "disabled"]);
    expect(POOL_ALLOCATION_STATUSES).toEqual(["active", "suspended", "released"]);
    expect(DISK_QUOTA_BACKENDS).toEqual(["xfs-pquota", "zfs-refquota", "none"]);
    expect(SHARED_READINESS_GATE_KEYS).toEqual([
      "diskQuota",
      "cgroupV2",
      "usernsAndHardening",
      "isolatedNetworks",
      "catalogOnlyPolicy",
    ]);

    for (const policy of POOL_ISOLATION_POLICIES) {
      expect(PoolIsolationPolicySchema.parse(policy)).toBe(policy);
    }
    for (const status of NODE_POOL_STATUSES) {
      expect(NodePoolStatusSchema.parse(status)).toBe(status);
    }
    for (const allocStatus of POOL_ALLOCATION_STATUSES) {
      expect(PoolAllocationStatusSchema.parse(allocStatus)).toBe(allocStatus);
    }
    for (const backend of DISK_QUOTA_BACKENDS) {
      expect(DiskQuotaBackendSchema.parse(backend)).toBe(backend);
    }
  });

  it("validates SharedReadinessGateSchema, SharedReadinessReportSchema, and wire alias", () => {
    const passing = makePassingReadiness();
    expect(SharedReadinessReportSchema.parse(passing)).toEqual(passing);
    expect(SharedReadinessReportWireSchema.parse(passing)).toEqual(passing);
    expect(findForbiddenPublicDtoKeys(passing)).toEqual([]);

    const failingGate = SharedReadinessGateSchema.parse({
      passed: false,
      detail: "XFS pquota not enabled",
      remediation: "Remount /var/lib/docker with pquota option",
    });
    expect(failingGate.passed).toBe(false);

    expect(
      SharedReadinessReportSchema.safeParse({
        ...passing,
        diskQuotaBackend: "ext4-magic",
      }).success,
    ).toBe(false);

    expect(
      SharedReadinessGateSchema.safeParse({
        passed: false,
        detail: "",
      }).success,
    ).toBe(false);
  });

  it("validates CreateNodePoolRequestSchema and rejects shared + allowCustomCompose (ADR-0052/0053)", () => {
    const validDedicated = CreateNodePoolRequestSchema.parse({
      clusterId: "cluster_default",
      name: "Acme Dedicated",
      slug: "acme-dedicated",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: "org_acme",
      allowCustomCompose: true,
    });
    expect(validDedicated.allowCustomCompose).toBe(true);

    const validShared = CreateNodePoolRequestSchema.parse({
      clusterId: "cluster_default",
      name: "EU Shared",
      slug: "eu-shared-1",
      isolationPolicy: "shared",
      allowCustomCompose: false,
    });
    expect(validShared.isolationPolicy).toBe("shared");

    const invalidSharedCompose = CreateNodePoolRequestSchema.safeParse({
      clusterId: "cluster_default",
      name: "Unsafe Shared",
      slug: "unsafe-shared",
      isolationPolicy: "shared",
      allowCustomCompose: true,
    });
    expect(invalidSharedCompose.success).toBe(false);

    for (const badSlug of ["SharedPool", "bad_slug", "-leading", "trailing-", ""]) {
      expect(
        CreateNodePoolRequestSchema.safeParse({
          clusterId: "cluster_default",
          name: "Bad Slug",
          slug: badSlug,
          isolationPolicy: "dedicated",
        }).success,
        badSlug,
      ).toBe(false);
    }
  });

  it("validates NodePoolDtoSchema, AssignNodeToPoolRequestSchema, and PoolAllocation schemas", () => {
    const poolDto = {
      id: "pool_shared_eu",
      clusterId: "cluster_default",
      name: "EU Shared",
      slug: "eu-shared",
      isolationPolicy: "shared" as const,
      dedicatedOrganizationId: null,
      allowCustomCompose: false,
      status: "active" as const,
      nodeCount: 3,
      sharedReadyNodeCount: 2,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(NodePoolDtoSchema.parse(poolDto)).toEqual(poolDto);
    expect(findForbiddenPublicDtoKeys(poolDto)).toEqual([]);

    expect(AssignNodeToPoolRequestSchema.parse({ hostId: "hst_worker_01" })).toEqual({
      hostId: "hst_worker_01",
    });
    expect(AssignNodeToPoolRequestSchema.safeParse({ hostId: "" }).success).toBe(false);

    const createAlloc = {
      organizationId: "org_acme",
      maxWorkloads: 10,
      maxReplicas: 20,
      maxCpuMilli: 4000,
      maxMemoryBytes: 4294967296,
      maxStorageBytes: 53687091200,
    };
    expect(CreatePoolAllocationRequestSchema.parse(createAlloc)).toEqual(createAlloc);
    expect(
      CreatePoolAllocationRequestSchema.safeParse({ ...createAlloc, maxCpuMilli: -1 }).success,
    ).toBe(false);

    const allocDto = {
      id: "pal_01",
      nodePoolId: "pool_shared_eu",
      status: "active" as const,
      ...createAlloc,
      usedWorkloads: 2,
      usedReplicas: 4,
      usedCpuMilli: 1000,
      usedMemoryBytes: 1073741824,
      usedStorageBytes: 5368709120,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(PoolAllocationDtoSchema.parse(allocDto)).toEqual(allocDto);
    expect(findForbiddenPublicDtoKeys(allocDto)).toEqual([]);
  });

  it("validates SchedulePreview schemas and HostDtoSchema backward compatibility", () => {
    const req = {
      replicas: 3,
      perReplicaCpuMilli: 500,
      perReplicaMemoryBytes: 536870912,
      perReplicaStorageBytes: 1073741824,
      requireDistinctFaultDomains: true,
      requireDistinctNodes: true,
    };
    expect(SchedulePreviewRequestSchema.parse(req)).toEqual(req);
    expect(SchedulePreviewRequestSchema.safeParse({ ...req, replicas: 0 }).success).toBe(false);
    expect(SchedulePreviewRequestSchema.safeParse({ ...req, replicas: 33 }).success).toBe(false);

    const placement = { replicaIndex: 0, hostId: "hst_01", faultDomainId: "fd_01" };
    expect(ScheduledReplicaPlacementSchema.parse(placement)).toEqual(placement);

    const res = {
      scheduled: true,
      placements: [placement],
      distinctFaultDomains: 1,
      distinctNodes: 1,
      errorCode: null,
      reason: null,
    };
    expect(SchedulePreviewResponseSchema.parse(res)).toEqual(res);

    const legacyHost = {
      id: "hst_ded_01",
      name: "Node 1",
      hostname: "node-1.internal",
      ipv4Address: "192.168.1.10",
      status: "ready" as const,
      hostingMode: "dedicated" as const,
      totalCpuMilli: 8000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "107374182400",
      securityReviewed: true,
      sharedApproved: false,
      metadata: {},
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(HostDtoSchema.parse(legacyHost)).toEqual(legacyHost);

    const poolHost = {
      ...legacyHost,
      nodePoolId: "pool_default",
      sharedReadiness: makePassingReadiness(),
      sharedReadinessCheckedAt: SAMPLE_TS,
    };
    expect(HostDtoSchema.parse(poolHost)).toEqual(poolHost);
  });
});
