import { describe, expect, it } from "vitest";
import { PLATFORM_OPS_ORG_ID } from "@hosting-panel/contracts";
import {
  evaluateHaTierPolicy,
  evaluateQuorumNodeFailure,
  evaluateSiteWarmFailoverPolicy,
  evaluateTenantComposeImportPolicy,
  selectDrainTargetHost,
  type DrainTargetHostCandidate,
} from "../src/index.js";

describe("@hosting-panel/policy-engine — HA Tier Policy (ADR-0052)", () => {
  it("evaluates single tier: requires desiredReplicas === 1 and permits local/S3 backup and local POSIX storage", () => {
    expect(
      evaluateHaTierPolicy({
        haTier: "single",
        desiredReplicas: 1,
        usesLocalPosixStorage: true,
        boundManagedServiceKinds: [],
        backupTargetKind: "local",
        backupTargetFaultDomainId: "fd_1",
        primaryFaultDomainId: "fd_1",
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateHaTierPolicy({
        haTier: "single",
        desiredReplicas: 1,
        usesLocalPosixStorage: false,
        boundManagedServiceKinds: ["postgres-ha"],
        backupTargetKind: "s3",
        backupTargetFaultDomainId: "fd_1",
        primaryFaultDomainId: "fd_1",
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateHaTierPolicy({
        haTier: "single",
        desiredReplicas: 1,
        usesLocalPosixStorage: true,
        boundManagedServiceKinds: [],
        backupTargetKind: null,
        backupTargetFaultDomainId: null,
        primaryFaultDomainId: "fd_1",
      }),
    ).toEqual({ allowed: true });

    const twoReplicas = evaluateHaTierPolicy({
      haTier: "single",
      desiredReplicas: 2,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: [],
      backupTargetKind: "local",
      backupTargetFaultDomainId: null,
      primaryFaultDomainId: "fd_1",
    });
    expect(twoReplicas.allowed).toBe(false);
    if (!twoReplicas.allowed) {
      expect(twoReplicas.errorCode).toBe("VALIDATION_ERROR");
    }
  });

  it("evaluates warm-failover tier: requires desiredReplicas === 1, permits local POSIX, requires cross-FD S3 backup target", () => {
    expect(
      evaluateHaTierPolicy({
        haTier: "warm-failover",
        desiredReplicas: 1,
        usesLocalPosixStorage: true,
        boundManagedServiceKinds: [],
        backupTargetKind: "s3",
        backupTargetFaultDomainId: "fd_offsite",
        primaryFaultDomainId: "fd_primary",
      }),
    ).toEqual({ allowed: true });

    // Rejects desiredReplicas !== 1
    const multiReplica = evaluateHaTierPolicy({
      haTier: "warm-failover",
      desiredReplicas: 2,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: [],
      backupTargetKind: "s3",
      backupTargetFaultDomainId: "fd_offsite",
      primaryFaultDomainId: "fd_primary",
    });
    expect(multiReplica.allowed).toBe(false);
    if (!multiReplica.allowed) {
      expect(multiReplica.errorCode).toBe("VALIDATION_ERROR");
    }

    // Rejects local backup target
    const localBackup = evaluateHaTierPolicy({
      haTier: "warm-failover",
      desiredReplicas: 1,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: [],
      backupTargetKind: "local",
      backupTargetFaultDomainId: "fd_offsite",
      primaryFaultDomainId: "fd_primary",
    });
    expect(localBackup.allowed).toBe(false);
    if (!localBackup.allowed) {
      expect(localBackup.errorCode).toBe("HOST_POLICY_DENIED");
    }

    // Rejects missing backup target
    const noBackup = evaluateHaTierPolicy({
      haTier: "warm-failover",
      desiredReplicas: 1,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: [],
      backupTargetKind: null,
      backupTargetFaultDomainId: null,
      primaryFaultDomainId: "fd_primary",
    });
    expect(noBackup.allowed).toBe(false);
    if (!noBackup.allowed) {
      expect(noBackup.errorCode).toBe("HOST_POLICY_DENIED");
    }

    // Rejects S3 target without fault domain
    const noFd = evaluateHaTierPolicy({
      haTier: "warm-failover",
      desiredReplicas: 1,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: [],
      backupTargetKind: "s3",
      backupTargetFaultDomainId: null,
      primaryFaultDomainId: "fd_primary",
    });
    expect(noFd.allowed).toBe(false);
    if (!noFd.allowed) {
      expect(noFd.errorCode).toBe("HOST_POLICY_DENIED");
    }

    // Rejects S3 target in the same fault domain as primary
    const sameFd = evaluateHaTierPolicy({
      haTier: "warm-failover",
      desiredReplicas: 1,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: [],
      backupTargetKind: "s3",
      backupTargetFaultDomainId: "fd_primary",
      primaryFaultDomainId: "fd_primary",
    });
    expect(sameFd.allowed).toBe(false);
    if (!sameFd.allowed) {
      expect(sameFd.errorCode).toBe("HOST_POLICY_DENIED");
    }
  });

  it("evaluates active-active tier: requires >=2 replicas, forbids local POSIX storage, requires cross-FD S3 target", () => {
    // Allowed with bound Managed Services + cross-FD S3 target
    expect(
      evaluateHaTierPolicy({
        haTier: "active-active",
        desiredReplicas: 2,
        usesLocalPosixStorage: false,
        boundManagedServiceKinds: ["mariadb-ha", "s3-ha", "valkey-ha"],
        backupTargetKind: "s3",
        backupTargetFaultDomainId: "fd_offsite",
        primaryFaultDomainId: "fd_primary",
      }),
    ).toEqual({ allowed: true });

    // Allowed when explicitly stateless (!usesLocalPosixStorage) with cross-FD S3 target
    expect(
      evaluateHaTierPolicy({
        haTier: "active-active",
        desiredReplicas: 3,
        usesLocalPosixStorage: false,
        boundManagedServiceKinds: [],
        backupTargetKind: "s3",
        backupTargetFaultDomainId: "fd_offsite",
        primaryFaultDomainId: "fd_primary",
      }),
    ).toEqual({ allowed: true });

    // Rejects < 2 replicas
    const singleReplica = evaluateHaTierPolicy({
      haTier: "active-active",
      desiredReplicas: 1,
      usesLocalPosixStorage: false,
      boundManagedServiceKinds: ["postgres-ha"],
      backupTargetKind: "s3",
      backupTargetFaultDomainId: "fd_offsite",
      primaryFaultDomainId: "fd_primary",
    });
    expect(singleReplica.allowed).toBe(false);
    if (!singleReplica.allowed) {
      expect(singleReplica.errorCode).toBe("VALIDATION_ERROR");
    }

    // Rejects local POSIX storage even when managed services are bound
    const localPosix = evaluateHaTierPolicy({
      haTier: "active-active",
      desiredReplicas: 2,
      usesLocalPosixStorage: true,
      boundManagedServiceKinds: ["postgres-ha"],
      backupTargetKind: "s3",
      backupTargetFaultDomainId: "fd_offsite",
      primaryFaultDomainId: "fd_primary",
    });
    expect(localPosix.allowed).toBe(false);
    if (!localPosix.allowed) {
      expect(localPosix.errorCode).toBe("HOST_POLICY_DENIED");
    }

    // Rejects same-FD S3 target
    const sameFd = evaluateHaTierPolicy({
      haTier: "active-active",
      desiredReplicas: 2,
      usesLocalPosixStorage: false,
      boundManagedServiceKinds: ["postgres-ha"],
      backupTargetKind: "s3",
      backupTargetFaultDomainId: "fd_primary",
      primaryFaultDomainId: "fd_primary",
    });
    expect(sameFd.allowed).toBe(false);
    if (!sameFd.allowed) {
      expect(sameFd.errorCode).toBe("HOST_POLICY_DENIED");
    }

    // Rejects local backup target
    const localBackup = evaluateHaTierPolicy({
      haTier: "active-active",
      desiredReplicas: 2,
      usesLocalPosixStorage: false,
      boundManagedServiceKinds: ["postgres-ha"],
      backupTargetKind: "local",
      backupTargetFaultDomainId: "fd_offsite",
      primaryFaultDomainId: "fd_primary",
    });
    expect(localBackup.allowed).toBe(false);
    if (!localBackup.allowed) {
      expect(localBackup.errorCode).toBe("HOST_POLICY_DENIED");
    }
  });
});

describe("@hosting-panel/policy-engine — Quorum Node Failure & Anti-Flapping (ADR-0050)", () => {
  const NOW = 1_766_000_000_000;

  it("refuses failover with only 1 distinct fault domain even after grace window", () => {
    const res = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1a",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1b",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 1_000,
        },
      ],
    });
    expect(res.confirmedOffline).toBe(false);
    expect(res.distinctObserverFaultDomains).toBe(1);
    expect(res.graceWindowElapsed).toBe(true);
  });

  it("ignores self-reports from targetHostId", () => {
    const res = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_target", // self-report must be ignored
          observerFaultDomainId: "fd_self",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 1_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_2",
          observerFaultDomainId: "fd_2",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 1_000,
        },
      ],
    });
    expect(res.confirmedOffline).toBe(false);
    expect(res.distinctObserverFaultDomains).toBe(1);
  });

  it("refuses failover before grace window elapses across 2 fault domains", () => {
    const res = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 40_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_2",
          observerFaultDomainId: "fd_2",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 20_000, // < 35_000ms grace
          lastObservedAtMs: NOW - 1_000,
        },
      ],
    });
    expect(res.confirmedOffline).toBe(false);
    expect(res.distinctObserverFaultDomains).toBe(2);
    expect(res.graceWindowElapsed).toBe(false);
  });

  it("ignores stale unreachable reports older than 60s", () => {
    const res = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 120_000,
          lastObservedAtMs: NOW - 61_000, // stale > 60s
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_2",
          observerFaultDomainId: "fd_2",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 1_000,
        },
      ],
    });
    expect(res.confirmedOffline).toBe(false);
    expect(res.distinctObserverFaultDomains).toBe(1);
  });

  it("confirms offline when >= 2 distinct fault domains report unreachable continuously past grace window", () => {
    const res = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 35_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_2",
          observerFaultDomainId: "fd_2",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 42_000,
          lastObservedAtMs: NOW - 1_000,
        },
        {
          // Report for a different target host must not pollute this decision
          targetHostId: "hst_other",
          observerHostId: "hst_obs_3",
          observerFaultDomainId: "fd_3",
          observedStatus: "healthy",
          firstObservedAtMs: NOW - 5_000,
          lastObservedAtMs: NOW - 1_000,
        },
      ],
    });
    expect(res.confirmedOffline).toBe(true);
    expect(res.distinctObserverFaultDomains).toBe(2);
    expect(res.graceWindowElapsed).toBe(true);
  });

  it("rejects failover via anti-flapping if any observer in a distinct fault domain reported healthy within 25s", () => {
    const blockedByRecentHealthy = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_2",
          observerFaultDomainId: "fd_2",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_3",
          observerFaultDomainId: "fd_3",
          observedStatus: "healthy",
          firstObservedAtMs: NOW - 30_000,
          lastObservedAtMs: NOW - 24_000, // within 25s
        },
      ],
    });
    expect(blockedByRecentHealthy.confirmedOffline).toBe(false);
    expect(blockedByRecentHealthy.reason).toMatch(/anti-flapping/i);
    expect(blockedByRecentHealthy.reason).toContain("25s");

    // An old healthy report (> 25s ago) does NOT block failover
    const allowedAfterHealthyAgedOut = evaluateQuorumNodeFailure({
      targetHostId: "hst_target",
      nowMs: NOW,
      reports: [
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_1",
          observerFaultDomainId: "fd_1",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_2",
          observerFaultDomainId: "fd_2",
          observedStatus: "unreachable",
          firstObservedAtMs: NOW - 45_000,
          lastObservedAtMs: NOW - 2_000,
        },
        {
          targetHostId: "hst_target",
          observerHostId: "hst_obs_3",
          observerFaultDomainId: "fd_3",
          observedStatus: "healthy",
          firstObservedAtMs: NOW - 50_000,
          lastObservedAtMs: NOW - 26_000, // > 25s ago
        },
      ],
    });
    expect(allowedAfterHealthyAgedOut.confirmedOffline).toBe(true);
  });
});

describe("@hosting-panel/policy-engine — Tenant Compose Import Policy (ADR-0052 §1.3 & ADR-0012)", () => {
  it("permits custom Compose import strictly only on dedicated pools with allowCustomCompose === true", () => {
    expect(
      evaluateTenantComposeImportPolicy({
        poolIsolationPolicy: "dedicated",
        allowCustomCompose: true,
      }),
    ).toEqual({ allowed: true });

    const dedicatedDisabled = evaluateTenantComposeImportPolicy({
      poolIsolationPolicy: "dedicated",
      allowCustomCompose: false,
    });
    expect(dedicatedDisabled.allowed).toBe(false);
    if (!dedicatedDisabled.allowed) {
      expect(dedicatedDisabled.errorCode).toBe("HOST_POLICY_DENIED");
    }

    const sharedDisabled = evaluateTenantComposeImportPolicy({
      poolIsolationPolicy: "shared",
      allowCustomCompose: false,
    });
    expect(sharedDisabled.allowed).toBe(false);
    if (!sharedDisabled.allowed) {
      expect(sharedDisabled.errorCode).toBe("HOST_POLICY_DENIED");
    }

    const sharedEnabledAttempt = evaluateTenantComposeImportPolicy({
      poolIsolationPolicy: "shared",
      allowCustomCompose: true,
    });
    expect(sharedEnabledAttempt.allowed).toBe(false);
    if (!sharedEnabledAttempt.allowed) {
      expect(sharedEnabledAttempt.errorCode).toBe("HOST_POLICY_DENIED");
    }
  });
});

describe("@hosting-panel/policy-engine — Site Warm-Failover Policy", () => {
  const validInput = {
    haTier: "warm-failover" as const,
    warmFailoverIntervalMinutes: 15,
    backupTargetKind: "s3" as const,
    backupTargetEnabled: true,
    backupTargetFaultDomainId: "fd_offsite",
    primaryHostFaultDomainId: "fd_primary",
    healthyWorkerNodeCount: 2,
  };

  it("allows single tier unconditionally regardless of backup target or node count", () => {
    expect(
      evaluateSiteWarmFailoverPolicy({
        haTier: "single",
        warmFailoverIntervalMinutes: null,
        backupTargetKind: null,
        backupTargetEnabled: false,
        backupTargetFaultDomainId: null,
        primaryHostFaultDomainId: "fd_primary",
        healthyWorkerNodeCount: 1,
      }),
    ).toEqual({ allowed: true });
  });

  it("rejects active-active tier without bound external DB and S3 services", () => {
    for (const boundExternalServiceKinds of [
      undefined,
      [],
      ["mariadb-ha" as const],
      ["postgres-ha" as const],
      ["s3-ha" as const],
      ["valkey-ha" as const],
      ["mariadb-ha" as const, "valkey-ha" as const],
    ]) {
      const res = evaluateSiteWarmFailoverPolicy({
        ...validInput,
        haTier: "active-active",
        boundExternalServiceKinds,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.errorCode).toBe("VALIDATION_ERROR");
        expect(res.reason).toBe("active_active_requires_external_services");
        expect(res.message.length).toBeGreaterThan(0);
      }
    }
  });

  it("allows active-active tier with external DB + S3 and healthy multi-node/multi-FD placement", () => {
    for (const dbKind of ["mariadb-ha", "postgres-ha"] as const) {
      expect(
        evaluateSiteWarmFailoverPolicy({
          ...validInput,
          haTier: "active-active",
          boundExternalServiceKinds: [dbKind, "s3-ha"],
          healthyWorkerNodeCount: 2,
          distinctWorkerFaultDomainCount: 2,
        }),
      ).toEqual({ allowed: true });

      // Backward-compatible when distinctWorkerFaultDomainCount is omitted
      expect(
        evaluateSiteWarmFailoverPolicy({
          ...validInput,
          haTier: "active-active",
          boundExternalServiceKinds: [dbKind, "s3-ha"],
          healthyWorkerNodeCount: 3,
        }),
      ).toEqual({ allowed: true });
    }
  });

  it("rejects active-active tier with fewer than 2 healthy workers or fault domains", () => {
    for (const count of [0, 1, 1.5, Number.NaN]) {
      const res = evaluateSiteWarmFailoverPolicy({
        ...validInput,
        haTier: "active-active",
        boundExternalServiceKinds: ["mariadb-ha", "s3-ha"],
        healthyWorkerNodeCount: count,
        distinctWorkerFaultDomainCount: 2,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.errorCode).toBe("HOST_POLICY_DENIED");
        expect(res.reason).toBe("active_active_insufficient_healthy_nodes");
      }
    }

    for (const fdCount of [0, 1, 1.5, Number.NaN]) {
      const res = evaluateSiteWarmFailoverPolicy({
        ...validInput,
        haTier: "active-active",
        boundExternalServiceKinds: ["postgres-ha", "s3-ha"],
        healthyWorkerNodeCount: 2,
        distinctWorkerFaultDomainCount: fdCount,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.errorCode).toBe("HOST_POLICY_DENIED");
        expect(res.reason).toBe("active_active_insufficient_fault_domains");
      }
    }
  });

  it("allows warm-failover when interval, enabled cross-FD S3 target, and healthy worker count pass", () => {
    for (const interval of [5, 15, 30, 60]) {
      expect(
        evaluateSiteWarmFailoverPolicy({
          ...validInput,
          warmFailoverIntervalMinutes: interval,
        }),
      ).toEqual({ allowed: true });
    }
    expect(
      evaluateSiteWarmFailoverPolicy({
        ...validInput,
        primaryHostFaultDomainId: null,
        healthyWorkerNodeCount: 3,
      }),
    ).toEqual({ allowed: true });
  });

  it("rejects invalid warm-failover intervals", () => {
    for (const interval of [null, undefined, 0, 10, 45, 120, Number.NaN]) {
      const res = evaluateSiteWarmFailoverPolicy({
        ...validInput,
        warmFailoverIntervalMinutes: interval,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.errorCode).toBe("VALIDATION_ERROR");
        expect(res.reason).toBe("invalid_warm_failover_interval");
      }
    }
  });

  it("rejects disabled, missing, local, or fault-domain-less backup targets", () => {
    for (const patch of [
      { backupTargetEnabled: false },
      { backupTargetEnabled: null },
      { backupTargetEnabled: undefined },
      { backupTargetKind: null },
      { backupTargetKind: undefined },
      { backupTargetKind: "local" as const },
      { backupTargetFaultDomainId: null },
      { backupTargetFaultDomainId: "   " },
    ]) {
      const res = evaluateSiteWarmFailoverPolicy({
        ...validInput,
        ...patch,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.errorCode).toBe("HOST_POLICY_DENIED");
        expect(res.reason).toBe("warm_failover_s3_target_required");
      }
    }
  });

  it("rejects S3 target in the same fault domain as the primary host", () => {
    const res = evaluateSiteWarmFailoverPolicy({
      ...validInput,
      backupTargetFaultDomainId: "fd_primary",
      primaryHostFaultDomainId: "fd_primary",
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.errorCode).toBe("HOST_POLICY_DENIED");
      expect(res.reason).toBe("warm_failover_same_fault_domain");
    }
  });

  it("rejects warm-failover when fewer than 2 healthy worker nodes exist", () => {
    for (const count of [-1, 0, 1, 1.5, Number.NaN]) {
      const res = evaluateSiteWarmFailoverPolicy({
        ...validInput,
        healthyWorkerNodeCount: count,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.errorCode).toBe("HOST_POLICY_DENIED");
        expect(res.reason).toBe("warm_failover_insufficient_healthy_nodes");
      }
    }
  });
});

describe("@hosting-panel/policy-engine — Drain Target Host Selection", () => {
  const makeNode = (
    overrides: Partial<DrainTargetHostCandidate> & { hostId: string },
  ): DrainTargetHostCandidate => ({
    faultDomainId: "fd_a",
    status: "ready",
    enrollmentStatus: "enrolled",
    nodeRoles: ["worker"],
    sharedReadinessReady: true,
    tunnelConnected: true,
    freeCpuMilli: 2000,
    freeMemoryBytes: 4 * 1024 ** 3,
    freeStorageBytes: 20 * 1024 ** 3,
    hostingMode: "dedicated",
    dedicatedOrganizationId: null,
    activeOrganizationIds: [],
    ...overrides,
  });

  it("excludes drainingHostId and ineligible status, enrollment, role, tunnel, and shared readiness candidates", () => {
    const nodes: DrainTargetHostCandidate[] = [
      makeNode({ hostId: "hst_draining", faultDomainId: "fd_b", freeCpuMilli: 9000 }),
      makeNode({ hostId: "hst_maint", status: "maintenance", faultDomainId: "fd_b" }),
      makeNode({ hostId: "hst_pending", enrollmentStatus: "pending", faultDomainId: "fd_b" }),
      makeNode({ hostId: "hst_edge", nodeRoles: ["edge"], faultDomainId: "fd_b" }),
      makeNode({ hostId: "hst_offline_tunnel", tunnelConnected: false, faultDomainId: "fd_b" }),
      makeNode({
        hostId: "hst_not_shared_ready",
        hostingMode: "shared",
        sharedReadinessReady: false,
        faultDomainId: "fd_b",
      }),
      makeNode({
        hostId: "hst_valid",
        hostingMode: "shared",
        sharedReadinessReady: true,
        faultDomainId: "fd_c",
      }),
    ];

    const res = selectDrainTargetHost({
      drainingHostId: "hst_draining",
      sourceFaultDomainId: "fd_a",
      organizationId: "org_acme",
      poolIsolationPolicy: "shared",
      nodes,
    });
    expect(res).toEqual({
      selected: true,
      hostId: "hst_valid",
      faultDomainId: "fd_c",
    });
  });

  it("enforces dedicated-host isolation across active allocations and dedicatedOrganizationId", () => {
    const otherOrgNode = makeNode({
      hostId: "hst_other_active",
      faultDomainId: "fd_b",
      activeOrganizationIds: ["org_other"],
    });
    const otherDedicatedNode = makeNode({
      hostId: "hst_other_bound",
      faultDomainId: "fd_b",
      dedicatedOrganizationId: "org_other",
    });
    const sameOrgNode = makeNode({
      hostId: "hst_same_org",
      faultDomainId: "fd_c",
      activeOrganizationIds: ["org_acme"],
      freeCpuMilli: 1500,
    });
    const unallocatedNode = makeNode({
      hostId: "hst_free",
      faultDomainId: "fd_c",
      activeOrganizationIds: [PLATFORM_OPS_ORG_ID],
      freeCpuMilli: 3000,
    });

    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "dedicated",
        nodes: [otherOrgNode, otherDedicatedNode],
      }).selected,
    ).toBe(false);

    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "dedicated",
        nodes: [otherOrgNode, otherDedicatedNode, sameOrgNode],
      }),
    ).toEqual({
      selected: true,
      hostId: "hst_same_org",
      faultDomainId: "fd_c",
    });

    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "dedicated",
        nodes: [otherOrgNode, sameOrgNode, unallocatedNode],
      }),
    ).toEqual({
      selected: true,
      hostId: "hst_free",
      faultDomainId: "fd_c",
    });

    // Dedicated host inside a shared pool check still refuses cross-org placement.
    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "shared",
        nodes: [otherOrgNode],
      }).selected,
    ).toBe(false);

    // Platform-ops unassigned sites are not blocked by dedicated hosts.
    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: PLATFORM_OPS_ORG_ID,
        poolIsolationPolicy: "dedicated",
        nodes: [otherOrgNode],
      }),
    ).toEqual({
      selected: true,
      hostId: "hst_other_active",
      faultDomainId: "fd_b",
    });

    // Shared hosts accept multiple organizations.
    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "shared",
        nodes: [
          makeNode({
            hostId: "hst_shared",
            hostingMode: "shared",
            faultDomainId: "fd_b",
            activeOrganizationIds: ["org_other"],
          }),
        ],
      }),
    ).toEqual({
      selected: true,
      hostId: "hst_shared",
      faultDomainId: "fd_b",
    });
  });

  it("prefers distinct fault domains first, falls back when none eligible, then breaks ties by headroom and hostId", () => {
    const sameFdBigger = makeNode({
      hostId: "hst_same_big",
      faultDomainId: "fd_a",
      freeCpuMilli: 8000,
      freeMemoryBytes: 16 * 1024 ** 3,
    });
    const distinctLow = makeNode({
      hostId: "hst_b_low",
      faultDomainId: "fd_b",
      freeCpuMilli: 1000,
      freeMemoryBytes: 2 * 1024 ** 3,
    });
    const distinctHighZ = makeNode({
      hostId: "hst_z_high",
      faultDomainId: "fd_c",
      freeCpuMilli: 4000,
      freeMemoryBytes: 8 * 1024 ** 3,
    });
    const distinctHighA = makeNode({
      hostId: "hst_a_high",
      faultDomainId: "fd_b",
      freeCpuMilli: 4000,
      freeMemoryBytes: 8 * 1024 ** 3,
    });

    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "dedicated",
        requiredCpuMilli: 500,
        requiredMemoryBytes: 1024 ** 3,
        nodes: [sameFdBigger, distinctLow, distinctHighZ, distinctHighA],
      }),
    ).toEqual({
      selected: true,
      hostId: "hst_a_high",
      faultDomainId: "fd_b",
    });

    // Falls back to same fault domain when distinct FD node is ineligible.
    expect(
      selectDrainTargetHost({
        drainingHostId: "hst_src",
        sourceFaultDomainId: "fd_a",
        organizationId: "org_acme",
        poolIsolationPolicy: "dedicated",
        nodes: [sameFdBigger, makeNode({ hostId: "hst_b_down", faultDomainId: "fd_b", status: "offline" })],
      }),
    ).toEqual({
      selected: true,
      hostId: "hst_same_big",
      faultDomainId: "fd_a",
    });
  });

  it("returns selected: false when no candidate has enough capacity or demand is invalid", () => {
    const res = selectDrainTargetHost({
      drainingHostId: "hst_src",
      sourceFaultDomainId: "fd_a",
      organizationId: "org_acme",
      poolIsolationPolicy: "dedicated",
      requiredCpuMilli: 10_000,
      nodes: [makeNode({ hostId: "hst_small", faultDomainId: "fd_b", freeCpuMilli: 1000 })],
    });
    expect(res.selected).toBe(false);
    if (!res.selected) {
      expect(res.reason).toMatch(/capacity/i);
    }

    const invalid = selectDrainTargetHost({
      drainingHostId: "hst_src",
      sourceFaultDomainId: "fd_a",
      organizationId: "org_acme",
      poolIsolationPolicy: "dedicated",
      requiredCpuMilli: 0,
      nodes: [makeNode({ hostId: "hst_ok", faultDomainId: "fd_b" })],
    });
    expect(invalid.selected).toBe(false);
    if (!invalid.selected) {
      expect(invalid.reason).toMatch(/invalid/i);
    }
  });
});
