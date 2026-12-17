import { posix } from "node:path";
import {
  SharedReadinessReportSchema,
  type DiskQuotaBackend,
  type SharedReadinessGate,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";

export const DEFAULT_DOCKER_DATA_ROOT = "/var/lib/docker" as const;
export const DEFAULT_XFS_QUOTA_PATHS = ["/usr/sbin/xfs_quota", "/usr/bin/xfs_quota"] as const;
export const REQUIRED_CGROUP_V2_CONTROLLERS = ["cpu", "memory", "io", "pids"] as const;

const MAX_GATE_TEXT_LENGTH = 300;
const MAX_MOUNT_LABEL_LENGTH = 160;
const MAX_FS_TYPE_LABEL_LENGTH = 48;

export interface ProcMountEntry {
  readonly device: string;
  readonly mountPoint: string;
  readonly fsType: string;
  readonly options: readonly string[];
}

export interface DiskQuotaEvaluation {
  readonly backend: DiskQuotaBackend;
  readonly gate: SharedReadinessGate;
}

export interface UsernsAndHardeningInputs {
  readonly dockerDaemonJsonContent: string | null;
  readonly nftablesTablePresent: boolean;
}

export interface IsolatedNetworksInputs {
  readonly dockerSocketPresent: boolean;
}

export interface SharedReadinessInputs {
  readonly procMountsContent: string | null;
  readonly dockerDataRoot?: string;
  readonly xfsQuotaBinaryPresent: boolean;
  readonly cgroupControllersContent: string | null;
  readonly dockerDaemonJsonContent: string | null;
  readonly nftablesTablePresent: boolean;
  readonly dockerSocketPresent: boolean;
  readonly checkedAt?: string;
}

function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      out += ch;
    } else {
      out += " ";
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function truncateGateText(text: string, maxLength: number = MAX_GATE_TEXT_LENGTH): string {
  const cleaned = stripControlChars(text);
  if (cleaned.length <= maxLength) {
    return cleaned.length > 0 ? cleaned : "Unknown readiness state";
  }
  return `${cleaned.slice(0, maxLength - 3)}...`;
}

function unescapeMountField(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function normalizeMountPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }
  const normalized = posix.normalize(trimmed);
  if (normalized === "/") {
    return "/";
  }
  return normalized.replace(/\/+$/, "") || "/";
}

export function parseProcMounts(content: string): ProcMountEntry[] {
  const entries: ProcMountEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) {
      continue;
    }

    const device = unescapeMountField(parts[0] ?? "");
    const mountPoint = unescapeMountField(parts[1] ?? "");
    const fsType = unescapeMountField(parts[2] ?? "");
    const rawOptions = unescapeMountField(parts[3] ?? "");
    if (!mountPoint) {
      continue;
    }

    const options = rawOptions
      .split(",")
      .map((opt) => opt.trim())
      .filter((opt) => opt.length > 0);

    entries.push({
      device,
      mountPoint,
      fsType,
      options,
    });
  }
  return entries;
}

export function findMountForPath(
  mounts: readonly ProcMountEntry[],
  targetPath: string = DEFAULT_DOCKER_DATA_ROOT,
): ProcMountEntry | null {
  const trimmedTarget = targetPath.trim();
  if (!trimmedTarget) {
    return null;
  }
  const normalizedTarget = trimmedTarget.startsWith("/")
    ? normalizeMountPath(trimmedTarget)
    : posix.resolve("/", trimmedTarget);
  if (!normalizedTarget) {
    return null;
  }

  let best: ProcMountEntry | null = null;
  let bestLength = -1;

  for (const entry of mounts) {
    const normalizedMount = normalizeMountPath(entry.mountPoint);
    if (!normalizedMount) {
      continue;
    }
    const matches =
      normalizedMount === "/"
        ? normalizedTarget.startsWith("/")
        : normalizedTarget === normalizedMount ||
          normalizedTarget.startsWith(`${normalizedMount}/`);
    if (matches && normalizedMount.length >= bestLength) {
      best = entry;
      bestLength = normalizedMount.length;
    }
  }

  return best;
}

export function detectDiskQuotaGate(
  mounts: readonly ProcMountEntry[],
  targetPath: string = DEFAULT_DOCKER_DATA_ROOT,
  xfsQuotaBinaryPresent: boolean = true,
): DiskQuotaEvaluation {
  const mount = findMountForPath(mounts, targetPath);
  if (!mount) {
    return {
      backend: "none",
      gate: {
        passed: false,
        detail: "Unable to resolve mounted filesystem for Docker data root",
        remediation:
          "Mount Docker data root on XFS with pquota/prjquota or ZFS dataset (ADR-0053).",
      },
    };
  }

  const mountLabel = truncateGateText(mount.mountPoint, MAX_MOUNT_LABEL_LENGTH);
  const fsLabel = truncateGateText(mount.fsType || "unknown", MAX_FS_TYPE_LABEL_LENGTH);

  if (mount.fsType === "xfs") {
    const hasProjectQuota =
      mount.options.includes("pquota") || mount.options.includes("prjquota");
    const hasQuotaDisabled =
      mount.options.includes("nopquota") || mount.options.includes("noquota");

    if (hasProjectQuota && !hasQuotaDisabled) {
      if (!xfsQuotaBinaryPresent) {
        return {
          backend: "xfs-pquota",
          gate: {
            passed: false,
            detail: truncateGateText(
              `XFS project quotas (pquota) mounted on ${mountLabel}, but xfs_quota binary is missing`,
            ),
            remediation: "Install xfsprogs (xfs_quota)",
          },
        };
      }
      return {
        backend: "xfs-pquota",
        gate: {
          passed: true,
          detail: truncateGateText(`XFS project quotas (pquota) active on ${mountLabel}`),
        },
      };
    }
  }

  if (mount.fsType === "zfs") {
    return {
      backend: "zfs-refquota",
      gate: {
        passed: true,
        detail: truncateGateText(`ZFS dataset (refquota-capable) mounted at ${mountLabel}`),
      },
    };
  }

  return {
    backend: "none",
    gate: {
      passed: false,
      detail: truncateGateText(
        `Filesystem ${fsLabel} on ${mountLabel} lacks XFS pquota or ZFS refquota`,
      ),
      remediation:
        "Mount Docker data root on XFS with pquota/prjquota or ZFS dataset (ADR-0053).",
    },
  };
}

export function evaluateCgroupV2Gate(cgroupControllersContent: string | null): SharedReadinessGate {
  if (cgroupControllersContent === null) {
    return {
      passed: false,
      detail: "cgroup v2 unified hierarchy not available",
      remediation:
        "Enable Linux unified cgroup v2 hierarchy with cpu, memory, io, and pids controllers.",
    };
  }

  const present = new Set(
    cgroupControllersContent
      .split(/\s+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
  const missing = REQUIRED_CGROUP_V2_CONTROLLERS.filter((controller) => !present.has(controller));

  if (missing.length > 0) {
    return {
      passed: false,
      detail: truncateGateText(`cgroup v2 missing required controller(s): ${missing.join(", ")}`),
      remediation: truncateGateText(
        `Enable cgroup v2 controllers (${missing.join(", ")}) in systemd/kernel configuration.`,
      ),
    };
  }

  return {
    passed: true,
    detail: "cgroup v2 unified hierarchy active with cpu, memory, io, and pids controllers",
  };
}

export function evaluateUsernsAndHardeningGate(
  inputs: UsernsAndHardeningInputs,
): SharedReadinessGate {
  let usernsIssue: string | null = null;

  if (inputs.dockerDaemonJsonContent === null) {
    usernsIssue = "Docker daemon configuration not found";
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(inputs.dockerDaemonJsonContent);
    } catch {
      parsed = null;
      usernsIssue = "Docker daemon configuration is invalid JSON";
    }

    if (usernsIssue === null) {
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        usernsIssue = "Docker daemon configuration must be a JSON object";
      } else {
        const usernsRemap = (parsed as Record<string, unknown>)["userns-remap"];
        if (typeof usernsRemap !== "string" || usernsRemap.trim().length === 0) {
          usernsIssue = "Docker daemon userns-remap is not enabled";
        }
      }
    }
  }

  const nftablesOk = inputs.nftablesTablePresent === true;

  if (usernsIssue === null && nftablesOk) {
    return {
      passed: true,
      detail: "Docker userns-remap and nftables baseline hardening active",
    };
  }

  if (usernsIssue !== null && !nftablesOk) {
    return {
      passed: false,
      detail: truncateGateText(`${usernsIssue}; nftables baseline table inactive`),
      remediation:
        'Enable "userns-remap" in Docker daemon config and apply the platform nftables baseline ruleset.',
    };
  }

  if (usernsIssue !== null) {
    return {
      passed: false,
      detail: truncateGateText(usernsIssue),
      remediation: 'Configure "userns-remap": "default" in Docker daemon config and restart Docker.',
    };
  }

  return {
    passed: false,
    detail: "Docker userns-remap active, but nftables baseline table is not loaded",
    remediation: "Install and apply the platform nftables baseline ruleset.",
  };
}

export function evaluateIsolatedNetworksGate(
  inputs: IsolatedNetworksInputs,
): SharedReadinessGate {
  if (inputs.dockerSocketPresent) {
    return {
      passed: true,
      detail: "Docker Engine runtime reachable for per-workload isolated 172.16.0.0/16 networks",
    };
  }

  return {
    passed: false,
    detail: "Docker Engine socket unavailable for isolated workload networking",
    remediation: "Ensure Docker Engine daemon is running and its runtime socket is accessible.",
  };
}

export function evaluateCatalogOnlyGate(): SharedReadinessGate {
  return {
    passed: true,
    detail: "Shared pools enforce catalog-only approved templates (ADR-0052/0053)",
  };
}

export function buildSharedReadinessReport(inputs: SharedReadinessInputs): SharedReadinessReport {
  const mounts = inputs.procMountsContent ? parseProcMounts(inputs.procMountsContent) : [];
  const targetPath = inputs.dockerDataRoot?.trim() || DEFAULT_DOCKER_DATA_ROOT;

  const diskQuotaResult = detectDiskQuotaGate(mounts, targetPath, inputs.xfsQuotaBinaryPresent);
  const cgroupV2 = evaluateCgroupV2Gate(inputs.cgroupControllersContent);
  const usernsAndHardening = evaluateUsernsAndHardeningGate({
    dockerDaemonJsonContent: inputs.dockerDaemonJsonContent,
    nftablesTablePresent: inputs.nftablesTablePresent,
  });
  const isolatedNetworks = evaluateIsolatedNetworksGate({
    dockerSocketPresent: inputs.dockerSocketPresent,
  });
  const catalogOnlyPolicy = evaluateCatalogOnlyGate();

  const gates = {
    diskQuota: diskQuotaResult.gate,
    cgroupV2,
    usernsAndHardening,
    isolatedNetworks,
    catalogOnlyPolicy,
  };

  const ready = Object.values(gates).every((gate) => gate.passed);

  return SharedReadinessReportSchema.parse({
    ready,
    checkedAt: inputs.checkedAt ?? new Date().toISOString(),
    diskQuotaBackend: diskQuotaResult.backend,
    gates,
  });
}
