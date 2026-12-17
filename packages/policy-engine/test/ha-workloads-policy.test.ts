import { describe, expect, it } from "vitest";
import {
  evaluateHaTierPolicy,
  evaluateQuorumNodeFailure,
  evaluateTenantComposeImportPolicy,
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

  it("rejects failover via anti-flapping if any observer in a distinct fault domain reported healthy within 10s", () => {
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
          firstObservedAtMs: NOW - 15_000,
          lastObservedAtMs: NOW - 9_000, // within 10s
        },
      ],
    });
    expect(blockedByRecentHealthy.confirmedOffline).toBe(false);
    expect(blockedByRecentHealthy.reason).toMatch(/anti-flapping/i);

    // An old healthy report (> 10s ago) does NOT block failover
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
          lastObservedAtMs: NOW - 15_000, // > 10s ago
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
