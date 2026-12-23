import {
  PLATFORM_OPS_ORG_ID,
  WARM_FAILOVER_INTERVAL_MINUTES,
  type BackupTargetKind,
  type HaTier,
  type HostingMode,
  type ManagedServiceKind,
  type ObserverHostStatus,
  type PoolIsolationPolicy,
} from "@hosting-panel/contracts";
import { scheduleWorkloadReplicas, type SchedulerCandidateNode } from "./scheduler.js";

export const DEFAULT_QUORUM_GRACE_WINDOW_MS = 35_000;
export const DEFAULT_QUORUM_MIN_FAULT_DOMAINS = 2;
export const RECENT_OBSERVER_REPORT_WINDOW_MS = 60_000;
export const ANTI_FLAPPING_HEALTHY_WINDOW_MS = 25_000;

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

export interface EvaluateSiteWarmFailoverPolicyInput {
  readonly haTier: HaTier;
  readonly warmFailoverIntervalMinutes: number | null | undefined;
  readonly backupTargetKind: BackupTargetKind | null | undefined;
  readonly backupTargetEnabled: boolean | null | undefined;
  readonly backupTargetFaultDomainId: string | null | undefined;
  readonly primaryHostFaultDomainId: string | null | undefined;
  readonly healthyWorkerNodeCount: number;
  readonly boundExternalServiceKinds?: readonly ManagedServiceKind[];
  readonly distinctWorkerFaultDomainCount?: number;
}

export type SiteWarmFailoverPolicyReason =
  | "active_active_requires_external_services"
  | "active_active_insufficient_healthy_nodes"
  | "active_active_insufficient_fault_domains"
  | "invalid_warm_failover_interval"
  | "warm_failover_s3_target_required"
  | "warm_failover_same_fault_domain"
  | "warm_failover_insufficient_healthy_nodes";

export type SiteWarmFailoverPolicyResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly errorCode: "VALIDATION_ERROR" | "HOST_POLICY_DENIED";
      readonly reason: SiteWarmFailoverPolicyReason;
      readonly message: string;
    };

const ALLOWED_WARM_FAILOVER_INTERVALS: ReadonlySet<number> = new Set(
  WARM_FAILOVER_INTERVAL_MINUTES,
);

export function evaluateSiteWarmFailoverPolicy(
  input: EvaluateSiteWarmFailoverPolicyInput,
): SiteWarmFailoverPolicyResult {
  if (input.haTier === "single") {
    return { allowed: true };
  }

  if (input.haTier === "active-active") {
    const boundKinds = new Set<ManagedServiceKind>(input.boundExternalServiceKinds ?? []);
    const hasExternalDb = boundKinds.has("mariadb-ha") || boundKinds.has("postgres-ha");
    const hasExternalS3 = boundKinds.has("s3-ha");
    if (!hasExternalDb || !hasExternalS3) {
      return {
        allowed: false,
        errorCode: "VALIDATION_ERROR",
        reason: "active_active_requires_external_services",
        message:
          "Active-active sites require bound external database (MariaDB/PostgreSQL) and external S3 storage services.",
      };
    }

    if (!Number.isInteger(input.healthyWorkerNodeCount) || input.healthyWorkerNodeCount < 2) {
      return {
        allowed: false,
        errorCode: "HOST_POLICY_DENIED",
        reason: "active_active_insufficient_healthy_nodes",
        message: "Active-active sites require at least 2 healthy worker nodes.",
      };
    }

    if (
      input.distinctWorkerFaultDomainCount !== undefined &&
      (!Number.isInteger(input.distinctWorkerFaultDomainCount) ||
        input.distinctWorkerFaultDomainCount < 2)
    ) {
      return {
        allowed: false,
        errorCode: "HOST_POLICY_DENIED",
        reason: "active_active_insufficient_fault_domains",
        message:
          "Active-active sites require healthy worker servers in at least 2 distinct fault domains.",
      };
    }

    return { allowed: true };
  }

  if (
    typeof input.warmFailoverIntervalMinutes !== "number" ||
    !ALLOWED_WARM_FAILOVER_INTERVALS.has(input.warmFailoverIntervalMinutes)
  ) {
    return {
      allowed: false,
      errorCode: "VALIDATION_ERROR",
      reason: "invalid_warm_failover_interval",
      message: `Warm-failover sync interval must be one of ${WARM_FAILOVER_INTERVAL_MINUTES.join(", ")} minutes`,
    };
  }

  if (input.backupTargetEnabled !== true) {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: "warm_failover_s3_target_required",
      message: "Warm-failover requires an enabled off-node S3 backup target (ADR-0052)",
    };
  }

  const targetCheck = checkCrossFaultDomainS3BackupTarget(
    "warm-failover",
    input.backupTargetKind,
    input.backupTargetFaultDomainId,
    input.primaryHostFaultDomainId,
  );
  if (!targetCheck.allowed) {
    const missingOrNonS3 =
      input.backupTargetKind !== "s3" ||
      input.backupTargetFaultDomainId === null ||
      input.backupTargetFaultDomainId === undefined ||
      input.backupTargetFaultDomainId.trim() === "";
    return {
      allowed: false,
      errorCode: targetCheck.errorCode,
      reason: missingOrNonS3
        ? "warm_failover_s3_target_required"
        : "warm_failover_same_fault_domain",
      message: targetCheck.reason,
    };
  }

  if (!Number.isInteger(input.healthyWorkerNodeCount) || input.healthyWorkerNodeCount < 2) {
    return {
      allowed: false,
      errorCode: "HOST_POLICY_DENIED",
      reason: "warm_failover_insufficient_healthy_nodes",
      message: "Warm-failover requires at least 2 healthy worker nodes",
    };
  }

  return { allowed: true };
}

export interface DrainTargetHostCandidate extends SchedulerCandidateNode {
  readonly tunnelConnected: boolean;
  readonly hostingMode?: HostingMode;
  readonly dedicatedOrganizationId?: string | null;
  readonly activeOrganizationIds?: readonly string[];
}

export interface SelectDrainTargetHostInput {
  readonly drainingHostId: string;
  readonly sourceFaultDomainId?: string | null;
  readonly organizationId: string;
  readonly poolIsolationPolicy: PoolIsolationPolicy;
  readonly requiredCpuMilli?: number;
  readonly requiredMemoryBytes?: number;
  readonly requiredStorageBytes?: number;
  readonly nodes: readonly DrainTargetHostCandidate[];
}

export type SelectDrainTargetHostResult =
  | {
      readonly selected: true;
      readonly hostId: string;
      readonly faultDomainId: string | null;
    }
  | {
      readonly selected: false;
      readonly reason: string;
    };

function isHostCompatibleWithOrganization(
  node: DrainTargetHostCandidate,
  organizationId: string,
  poolIsolationPolicy: PoolIsolationPolicy,
): boolean {
  if (organizationId === PLATFORM_OPS_ORG_ID) {
    return true;
  }

  const isDedicatedScope =
    node.hostingMode === "dedicated" ||
    (node.hostingMode === undefined && poolIsolationPolicy === "dedicated") ||
    (node.dedicatedOrganizationId !== null && node.dedicatedOrganizationId !== undefined);

  if (!isDedicatedScope) {
    return true;
  }

  if (
    node.dedicatedOrganizationId !== null &&
    node.dedicatedOrganizationId !== undefined &&
    node.dedicatedOrganizationId !== PLATFORM_OPS_ORG_ID &&
    node.dedicatedOrganizationId !== organizationId
  ) {
    return false;
  }

  const activeOrgs = node.activeOrganizationIds ?? [];
  return !activeOrgs.some(
    (activeOrgId) => activeOrgId !== PLATFORM_OPS_ORG_ID && activeOrgId !== organizationId,
  );
}

export function selectDrainTargetHost(
  input: SelectDrainTargetHostInput,
): SelectDrainTargetHostResult {
  const {
    drainingHostId,
    sourceFaultDomainId = null,
    organizationId,
    poolIsolationPolicy,
    requiredCpuMilli = 1,
    requiredMemoryBytes = 1,
    requiredStorageBytes = 0,
    nodes,
  } = input;

  const request = {
    replicas: 1,
    perReplicaCpuMilli: requiredCpuMilli,
    perReplicaMemoryBytes: requiredMemoryBytes,
    perReplicaStorageBytes: requiredStorageBytes,
    requireDistinctFaultDomains: false,
    requireDistinctNodes: false,
  };

  const candidates = nodes.filter(
    (node) =>
      node.hostId !== drainingHostId &&
      node.tunnelConnected === true &&
      isHostCompatibleWithOrganization(node, organizationId, poolIsolationPolicy),
  );

  if (candidates.length === 0) {
    return {
      selected: false,
      reason: "No eligible connected target host satisfies isolation policy for drain",
    };
  }

  const hasSourceFd =
    typeof sourceFaultDomainId === "string" && sourceFaultDomainId.trim().length > 0;
  if (hasSourceFd) {
    const distinctFdCandidates = candidates.filter(
      (node) => node.faultDomainId !== null && node.faultDomainId !== sourceFaultDomainId,
    );
    if (distinctFdCandidates.length > 0) {
      const distinctResult = scheduleWorkloadReplicas({
        poolIsolationPolicy,
        nodes: distinctFdCandidates,
        request,
      });
      if (distinctResult.scheduled && distinctResult.placements[0]) {
        return {
          selected: true,
          hostId: distinctResult.placements[0].hostId,
          faultDomainId: distinctResult.placements[0].faultDomainId,
        };
      }
    }
  }

  const fallbackResult = scheduleWorkloadReplicas({
    poolIsolationPolicy,
    nodes: candidates,
    request,
  });
  if (fallbackResult.scheduled && fallbackResult.placements[0]) {
    return {
      selected: true,
      hostId: fallbackResult.placements[0].hostId,
      faultDomainId: fallbackResult.placements[0].faultDomainId,
    };
  }

  return {
    selected: false,
    reason: fallbackResult.reason ?? "No eligible target host available for drain",
  };
}
