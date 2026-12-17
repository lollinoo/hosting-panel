import type {
  BackupTargetKind,
  HaTier,
  ManagedServiceKind,
  ObserverHostStatus,
  PoolIsolationPolicy,
} from "@hosting-panel/contracts";

export const DEFAULT_QUORUM_GRACE_WINDOW_MS = 35_000;
export const DEFAULT_QUORUM_MIN_FAULT_DOMAINS = 2;
export const RECENT_OBSERVER_REPORT_WINDOW_MS = 60_000;
export const ANTI_FLAPPING_HEALTHY_WINDOW_MS = 10_000;

export interface EvaluateHaTierPolicyInput {
  readonly haTier: HaTier;
  readonly desiredReplicas: number;
  readonly usesLocalPosixStorage: boolean;
  readonly boundManagedServiceKinds?: readonly ManagedServiceKind[];
  readonly backupTargetKind?: BackupTargetKind | null;
  readonly backupTargetFaultDomainId?: string | null;
  readonly primaryFaultDomainId?: string | null;
}

export type HaTierPolicyResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly errorCode: "VALIDATION_ERROR" | "HOST_POLICY_DENIED";
      readonly reason: string;
    };

function checkCrossFaultDomainS3BackupTarget(
  haTier: Exclude<HaTier, "single">,
  backupTargetKind: BackupTargetKind | null | undefined,
  backupTargetFaultDomainId: string | null | undefined,
  primaryFaultDomainId: string | null | undefined,
): HaTierPolicyResult {
  if (backupTargetKind !== "s3") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: `HA tier '${haTier}' requires an off-node S3 backup target (ADR-0052)`,
    };
  }

  if (backupTargetFaultDomainId === null || backupTargetFaultDomainId === undefined || backupTargetFaultDomainId.trim() === "") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: `HA tier '${haTier}' requires the S3 backup target to specify a fault domain (ADR-0052)`,
    };
  }

  if (backupTargetFaultDomainId === primaryFaultDomainId) {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: `HA tier '${haTier}' requires the S3 backup target in a distinct fault domain from the primary node (ADR-0052)`,
    };
  }

  return { allowed: true };
}

export function evaluateHaTierPolicy(input: EvaluateHaTierPolicyInput): HaTierPolicyResult {
  const {
    haTier,
    desiredReplicas,
    usesLocalPosixStorage,
    boundManagedServiceKinds = [],
    backupTargetKind,
    backupTargetFaultDomainId,
    primaryFaultDomainId,
  } = input;

  if (!Number.isInteger(desiredReplicas) || desiredReplicas < 1 || desiredReplicas > 32) {
    return {
      allowed: false,
      errorCode: "VALIDATION_ERROR",
      reason: "desiredReplicas must be an integer between 1 and 32",
    };
  }

  if (haTier === "single") {
    if (desiredReplicas !== 1) {
      return {
        allowed: false,
        errorCode: "VALIDATION_ERROR",
        reason: "HA tier 'single' requires desiredReplicas === 1",
      };
    }
    return { allowed: true };
  }

  if (haTier === "warm-failover") {
    if (desiredReplicas !== 1) {
      return {
        allowed: false,
        errorCode: "VALIDATION_ERROR",
        reason: "HA tier 'warm-failover' requires desiredReplicas === 1",
      };
    }
    return checkCrossFaultDomainS3BackupTarget(
      "warm-failover",
      backupTargetKind,
      backupTargetFaultDomainId,
      primaryFaultDomainId,
    );
  }

  if (desiredReplicas < 2) {
    return {
      allowed: false,
      errorCode: "VALIDATION_ERROR",
      reason: "HA tier 'active-active' requires desiredReplicas >= 2",
    };
  }

  if (usesLocalPosixStorage === true) {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason:
        "HA tier 'active-active' forbids local POSIX storage; externalize state to Managed Services per ADR-0052 §1.2",
    };
  }

  // Explicitly ensure active-active has either bound Managed Services or stateless declaration (!usesLocalPosixStorage).
  if (boundManagedServiceKinds.length === 0 && usesLocalPosixStorage) {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason:
        "HA tier 'active-active' requires at least one bound Managed Service or a stateless workload declaration",
    };
  }

  return checkCrossFaultDomainS3BackupTarget(
    "active-active",
    backupTargetKind,
    backupTargetFaultDomainId,
    primaryFaultDomainId,
  );
}

export interface QuorumObserverReportInput {
  readonly targetHostId: string;
  readonly observerHostId: string;
  readonly observerFaultDomainId: string;
  readonly observedStatus: ObserverHostStatus;
  readonly firstObservedAtMs: number;
  readonly lastObservedAtMs: number;
}

export interface EvaluateQuorumNodeFailureInput {
  readonly targetHostId: string;
  readonly reports: readonly QuorumObserverReportInput[];
  readonly graceWindowMs?: number;
  readonly minDistinctFaultDomains?: number;
  readonly nowMs?: number;
}

export interface QuorumNodeFailureEvaluationResult {
  readonly confirmedOffline: boolean;
  readonly distinctObserverFaultDomains: number;
  readonly graceWindowElapsed: boolean;
  readonly reason: string;
}

export function evaluateQuorumNodeFailure(
  input: EvaluateQuorumNodeFailureInput,
): QuorumNodeFailureEvaluationResult {
  const {
    targetHostId,
    reports,
    graceWindowMs = DEFAULT_QUORUM_GRACE_WINDOW_MS,
    minDistinctFaultDomains = DEFAULT_QUORUM_MIN_FAULT_DOMAINS,
    nowMs = Date.now(),
  } = input;

  if (
    !targetHostId ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(graceWindowMs) ||
    graceWindowMs < 0 ||
    !Number.isInteger(minDistinctFaultDomains) ||
    minDistinctFaultDomains < 1
  ) {
    return {
      confirmedOffline: false,
      distinctObserverFaultDomains: 0,
      graceWindowElapsed: false,
      reason: "Invalid quorum node failure evaluation parameters",
    };
  }

  const peerReports = reports.filter(
    (report) =>
      report.targetHostId === targetHostId &&
      report.observerHostId !== targetHostId &&
      report.observerFaultDomainId.trim().length > 0,
  );

  const recentUnreachable = peerReports.filter(
    (report) =>
      report.observedStatus === "unreachable" &&
      Number.isFinite(report.firstObservedAtMs) &&
      Number.isFinite(report.lastObservedAtMs) &&
      report.firstObservedAtMs <= report.lastObservedAtMs &&
      report.lastObservedAtMs >= nowMs - RECENT_OBSERVER_REPORT_WINDOW_MS,
  );

  const reportsByFaultDomain = new Map<string, QuorumObserverReportInput[]>();
  for (const report of recentUnreachable) {
    const existing = reportsByFaultDomain.get(report.observerFaultDomainId);
    if (existing) {
      existing.push(report);
    } else {
      reportsByFaultDomain.set(report.observerFaultDomainId, [report]);
    }
  }

  const totalDistinctUnreachableFds = reportsByFaultDomain.size;
  let qualifyingFaultDomains = 0;
  for (const fdReports of reportsByFaultDomain.values()) {
    const hasElapsedObserver = fdReports.some(
      (report) => nowMs - report.firstObservedAtMs >= graceWindowMs,
    );
    if (hasElapsedObserver) {
      qualifyingFaultDomains += 1;
    }
  }

  const graceWindowElapsed =
    totalDistinctUnreachableFds >= minDistinctFaultDomains
      ? qualifyingFaultDomains >= minDistinctFaultDomains
      : qualifyingFaultDomains > 0 && qualifyingFaultDomains === totalDistinctUnreachableFds;

  const recentHealthy = peerReports.find(
    (report) =>
      report.observedStatus === "healthy" &&
      Number.isFinite(report.lastObservedAtMs) &&
      report.lastObservedAtMs >= nowMs - ANTI_FLAPPING_HEALTHY_WINDOW_MS,
  );

  if (recentHealthy) {
    return {
      confirmedOffline: false,
      distinctObserverFaultDomains: totalDistinctUnreachableFds,
      graceWindowElapsed,
      reason: `Anti-flapping guard rejected failover: observer '${recentHealthy.observerHostId}' in fault domain '${recentHealthy.observerFaultDomainId}' reported '${targetHostId}' healthy within the last ${ANTI_FLAPPING_HEALTHY_WINDOW_MS / 1000}s`,
    };
  }

  if (totalDistinctUnreachableFds < minDistinctFaultDomains) {
    return {
      confirmedOffline: false,
      distinctObserverFaultDomains: totalDistinctUnreachableFds,
      graceWindowElapsed,
      reason: `Quorum not met: only ${totalDistinctUnreachableFds} of ${minDistinctFaultDomains} distinct fault domains report '${targetHostId}' unreachable`,
    };
  }

  if (qualifyingFaultDomains < minDistinctFaultDomains) {
    return {
      confirmedOffline: false,
      distinctObserverFaultDomains: totalDistinctUnreachableFds,
      graceWindowElapsed: false,
      reason: `Grace window (${graceWindowMs}ms) has not elapsed in ${minDistinctFaultDomains} distinct fault domains (elapsed in ${qualifyingFaultDomains})`,
    };
  }

  return {
    confirmedOffline: true,
    distinctObserverFaultDomains: qualifyingFaultDomains,
    graceWindowElapsed: true,
    reason: `Node '${targetHostId}' confirmed offline by ${qualifyingFaultDomains} distinct fault domains after ${graceWindowMs}ms grace window`,
  };
}

export interface EvaluateTenantComposeImportPolicyInput {
  readonly poolIsolationPolicy: PoolIsolationPolicy;
  readonly allowCustomCompose: boolean;
}

export type TenantComposeImportPolicyResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly errorCode: "HOST_POLICY_DENIED";
      readonly reason: string;
    };

export function evaluateTenantComposeImportPolicy(
  input: EvaluateTenantComposeImportPolicyInput,
): TenantComposeImportPolicyResult {
  if (input.poolIsolationPolicy === "dedicated" && input.allowCustomCompose === true) {
    return { allowed: true };
  }

  if (input.poolIsolationPolicy === "shared") {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: "Custom Docker Compose import is prohibited on shared node pools (ADR-0012, ADR-0052 §1.3)",
    };
  }

  return {
    allowed: false,
    errorCode: "HOST_POLICY_DENIED",
    reason: "Custom Docker Compose import is not enabled on this dedicated node pool (ADR-0052 §1.3)",
  };
}
