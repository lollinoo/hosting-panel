import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  DecommissionWorkerIpcRequestSchema,
  DecommissionWorkerIpcResultSchema,
  HOST_DISK_PATHS,
  HostAgentHealthResponseSchema,
  HostTelemetryWireSchema,
  WireguardPeersProbeResultSchema,
  WireguardReconcileIpcRequestSchema,
  WireguardReconcileIpcResultSchema,
  redactSensitiveValue,
  type DecommissionWorkerIpcRequest,
  type DecommissionWorkerIpcResult,
  type HostAgentHealthResponse,
  type HostDiskPath,
  type SharedReadinessReport,
  type WireguardPeersProbeResult,
  type WireguardReconcileIpcRequest,
  type WireguardReconcileIpcResult,
} from "@hosting-panel/contracts";
import {
  createApprovedHostMaintenanceCommand,
  createApprovedHostSecurityCommand,
  HOST_JOB_TRIGGER_DIR,
  HOST_JOB_UNITS,
  HOST_JOBS,
  HOST_JOURNAL_MAX_LINES,
  HOST_JOURNAL_UNITS,
  HOST_SERVICE_UNITS,
  hostAgentError,
  type ApprovedHostMaintenanceCommand,
  type ApprovedHostSecurityCommand,
  type HostAgentPort,
  type HostDisk,
  type HostFirewallSets,
  type HostFirewallState,
  type HostJob,
  type HostJobState,
  type HostJournalLine,
  type HostJournalUnit,
  type HostOsPackages,
  type HostServiceState,
  type HostMaintenanceResult,
  type HostSecurityResult,
  type HostTelemetry,
} from "@hosting-panel/host-agent-contracts";
import {
  DEDICATED_NFTABLES_RULESET_SHA256,
  HostPolicyDeniedError,
  INSTALLED_NFTABLES_RULESET_PATH,
  PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH,
  REPO_DEDICATED_NFTABLES_RULESET_PATH,
  WORKER_FIREWALL_TABLE_NAME,
  buildEdgeWgAllowlistNftProgram,
  resolveDefaultNftablesRulesetPath,
  verifyStaticNftablesRuleset,
} from "./nftables-baseline.js";
import { buildFirewallSetsProgram, parseFirewallListing, validateFirewallSets } from "./firewall-sets.js";
import {
  HOST_JOB_RUNNING,
  HOST_JOB_UNITS_MISSING,
  HOST_TOOL_FAILED,
  hostJobState,
  hostToolFailed,
  parseAptUpgradeSimulation,
  parseHostServices,
  parseJournalJson,
  parseSystemctlShow,
} from "./host-parsers.js";
import {
  DEFAULT_DOCKER_DATA_ROOT,
  DEFAULT_XFS_QUOTA_PATHS,
  buildSharedReadinessReport,
} from "./shared-readiness.js";
import {
  DEFAULT_WIREGUARD_INTERFACE_NAME,
  assertSafeWireguardInterfaceName,
  buildWireguardInterfaceConfig,
  probeWireguardInterface,
} from "./wireguard-mesh.js";

const execFileAsync = promisify(execFile);

export const HOST_AGENT_VERSION = "0.2.0" as const;

export const ALLOWED_LINUX_BINARIES = [
  "/usr/sbin/nft",
  "/usr/bin/nft",
  "/usr/bin/uname",
  "/usr/bin/df",
  "/usr/bin/systemctl",
  "/usr/bin/journalctl",
  "/usr/bin/apt-get",
  "/usr/bin/wg",
] as const;

export type AllowedLinuxBinary = (typeof ALLOWED_LINUX_BINARIES)[number];

const ALLOWED_LINUX_BINARIES_SET: ReadonlySet<string> = new Set(ALLOWED_LINUX_BINARIES);

export const SANITIZED_LINUX_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
  LC_ALL: "C",
});

export interface ExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly maxBuffer?: number;
}

export type ExecFileRunner = (
  binaryPath: AllowedLinuxBinary,
  args: readonly string[],
  options?: RunOptions,
) => Promise<ExecFileResult>;

const SAFE_ARG_PATTERN = /^[^\r\n\0]{1,512}$/;
const SAFE_WG_IFACE_PATTERN = /^[a-zA-Z0-9_-]{1,15}$/;
export const DECOMMISSION_UNIT_NAME = "hp-worker-decommission" as const;

const NFT_LIST_FORM = ["-j", "list", "table", "inet", "hp_dedicated_filter"] as const;
const NFT_WORKER_LIST_FORM = ["-j", "list", "table", "inet", WORKER_FIREWALL_TABLE_NAME] as const;
const SAFE_TEMP_DIR_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isTempProgramPath(filePath: string, prefix: string, fileName: string): boolean {
  for (const tmpRoot of new Set([os.tmpdir(), "/tmp"])) {
    const base = `${tmpRoot}/${prefix}`;
    if (!filePath.startsWith(base)) {
      continue;
    }
    const rest = filePath.slice(base.length);
    const slashIndex = rest.indexOf("/");
    if (slashIndex <= 0) {
      continue;
    }
    const token = rest.slice(0, slashIndex);
    const tail = rest.slice(slashIndex + 1);
    if (tail === fileName && SAFE_TEMP_DIR_TOKEN_PATTERN.test(token)) {
      return true;
    }
  }
  return false;
}

function isAllowedNftFilePath(filePath: string): boolean {
  if (
    !isAbsolute(filePath) ||
    normalize(filePath) !== filePath ||
    /[\r\n\0]/.test(filePath) ||
    filePath.split("/").includes("..")
  ) {
    return false;
  }
  if (
    filePath === PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH ||
    filePath === REPO_DEDICATED_NFTABLES_RULESET_PATH
  ) {
    return true;
  }
  return (
    isTempProgramPath(filePath, "hp-nft-", "sets.nft") ||
    isTempProgramPath(filePath, "hp-edge-wg-", "hp-edge-wg.nft")
  );
}
const SYSTEMCTL_SERVICES_FORM: readonly string[] = [
  "show", "--timestamp=unix", "--property=Id,ActiveState,ActiveEnterTimestamp,NRestarts", "--",
  ...HOST_SERVICE_UNITS.map((u) => `${u}.service`),
];
const systemctlJobForm = (unit: string): string[] => [
  "show", "--timestamp=unix",
  "--property=Id,LoadState,ActiveState,Result,ExecMainStartTimestamp,ExecMainExitTimestamp,ExecMainStatus", "--",
  `${unit}.service`, `${unit}.path`,
];
const journalctlForm = (unit: string, lines: string): string[] => [
  `--unit=${unit}.service`, `--lines=${lines}`, "--output=json", "--output-fields=MESSAGE", "--no-pager", "--quiet",
];
const sameArgs = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** R198 2.1: nft, systemctl, journalctl, apt-get and wg run only with one of their fixed argument forms. */
export function isClosedArgumentForm(binaryPath: AllowedLinuxBinary, args: readonly string[]): boolean {
  switch (binaryPath) {
    case "/usr/sbin/nft":
    case "/usr/bin/nft":
      if (sameArgs(args, NFT_LIST_FORM) || sameArgs(args, NFT_WORKER_LIST_FORM)) {
        return true;
      }
      if (args.length === 2 && args[0] === "-f") {
        return isAllowedNftFilePath(args[1] ?? "");
      }
      if (args.length === 3 && args[0] === "-c" && args[1] === "-f") {
        return isAllowedNftFilePath(args[2] ?? "");
      }
      return false;
    case "/usr/bin/systemctl":
      return (
        sameArgs(args, SYSTEMCTL_SERVICES_FORM) ||
        Object.values(HOST_JOB_UNITS).some((u) => sameArgs(args, systemctlJobForm(u))) ||
        sameArgs(args, systemctlJobForm(DECOMMISSION_UNIT_NAME))
      );
    case "/usr/bin/journalctl": {
      const n = (args[1] ?? "").match(/^--lines=([1-9]\d{0,2})$/)?.[1];
      return n !== undefined && Number(n) <= HOST_JOURNAL_MAX_LINES && HOST_JOURNAL_UNITS.some((u) => sameArgs(args, journalctlForm(u, n)));
    }
    case "/usr/bin/apt-get":
      return sameArgs(args, ["-s", "upgrade"]);
    case "/usr/bin/wg": {
      if (args.length !== 3 || !SAFE_WG_IFACE_PATTERN.test(args[1] ?? "")) {
        return false;
      }
      if (args[0] === "show" && args[2] === "dump") {
        return true;
      }
      if (args[0] === "syncconf" && args[2] === `/run/hosting-panel/${args[1]}.syncconf`) {
        return true;
      }
      return false;
    }
    default:
      return true;
  }
}

export async function runAllowlistedBinary(
  binaryPath: AllowedLinuxBinary,
  args: readonly string[],
  options: RunOptions = {},
): Promise<ExecFileResult> {
  if (!ALLOWED_LINUX_BINARIES_SET.has(binaryPath)) {
    throw new HostPolicyDeniedError("Requested Linux binary is not allowlisted");
  }

  if (!isClosedArgumentForm(binaryPath, args)) {
    throw new HostPolicyDeniedError("Requested arguments are not an accepted form");
  }

  for (const arg of args) {
    if (!SAFE_ARG_PATTERN.test(arg)) {
      throw new HostPolicyDeniedError("Unsafe control characters in binary argument array");
    }
  }

  const pending = execFileAsync(binaryPath, [...args], {
    shell: false,
    env: SANITIZED_LINUX_ENV,
    timeout: 10_000,
    maxBuffer: options.maxBuffer ?? 256 * 1024,
    windowsHide: true,
  });
  // stdin always closes, so no program waits on it.
  pending.child?.stdin?.on("error", () => undefined);
  pending.child?.stdin?.end();
  const { stdout, stderr } = await pending;

  return {
    stdout: String(stdout),
    stderr: String(stderr),
  };
}

interface CpuTickSample {
  readonly total: bigint;
  readonly idleAll: bigint;
}

export function parseProcStatCpuLine(procStatContent: string): CpuTickSample | null {
  const lines = procStatContent.split("\n");
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("cpu ")) {
      continue;
    }

    const parts = trimmed.split(/\s+/).slice(1);
    if (parts.length < 4) {
      return null;
    }

    const values: bigint[] = [];
    for (const part of parts) {
      if (!/^\d+$/.test(part)) {
        break;
      }
      values.push(BigInt(part));
    }

    if (values.length < 4) {
      return null;
    }

    let total = 0n;
    for (const val of values) {
      total += val;
    }

    const idle = values[3] ?? 0n;
    const iowait = values[4] ?? 0n;
    return {
      total,
      idleAll: idle + iowait,
    };
  }

  return null;
}

export function parseProcMeminfoBytes(procMeminfoContent: string): {
  readonly totalBytes: bigint;
  readonly availableBytes: bigint;
  readonly usedBytes: bigint;
} | null {
  let memTotalKb: bigint | null = null;
  let memAvailableKb: bigint | null = null;
  let memFreeKb = 0n;
  let buffersKb = 0n;
  let cachedKb = 0n;

  for (const rawLine of procMeminfoContent.split("\n")) {
    const match = rawLine.trim().match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB\b/i);
    if (!match) {
      continue;
    }
    const key = match[1];
    const valueKb = BigInt(match[2] ?? "0");
    if (key === "MemTotal") {
      memTotalKb = valueKb;
    } else if (key === "MemAvailable") {
      memAvailableKb = valueKb;
    } else if (key === "MemFree") {
      memFreeKb = valueKb;
    } else if (key === "Buffers") {
      buffersKb = valueKb;
    } else if (key === "Cached") {
      cachedKb = valueKb;
    }
  }

  if (memTotalKb === null || memTotalKb <= 0n) {
    return null;
  }

  const effectiveAvailableKb =
    memAvailableKb !== null ? memAvailableKb : memFreeKb + buffersKb + cachedKb;
  const clampedAvailableKb =
    effectiveAvailableKb > memTotalKb ? memTotalKb : effectiveAvailableKb;
  const totalBytes = memTotalKb * 1024n;
  const availableBytes = clampedAvailableKb * 1024n;
  const usedBytes = totalBytes >= availableBytes ? totalBytes - availableBytes : 0n;

  return {
    totalBytes,
    availableBytes,
    usedBytes,
  };
}

function clampCpuPercent(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  if (value > 100) {
    return 100;
  }
  return Number(value.toFixed(2));
}

function computeCpuUsageFromSamples(prev: CpuTickSample, next: CpuTickSample): number {
  const totalDelta = next.total - prev.total;
  const idleDelta = next.idleAll - prev.idleAll;
  if (totalDelta <= 0n) {
    if (next.total <= 0n) {
      return 0;
    }
    const busyCumulative = next.total >= next.idleAll ? next.total - next.idleAll : 0n;
    return clampCpuPercent((Number(busyCumulative) / Number(next.total)) * 100);
  }

  const busyDelta = totalDelta >= idleDelta ? totalDelta - idleDelta : 0n;
  return clampCpuPercent((Number(busyDelta) / Number(totalDelta)) * 100);
}

function isMissingCapNetAdminError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (code === "EPERM" || code === "EACCES") {
    return true;
  }
  const stderr = String((err as { stderr?: unknown }).stderr ?? "");
  const combined = `${err.message}\n${stderr}`;
  return /operation not permitted|permission denied|cache initialization failed/i.test(combined);
}

// Shipped formula: used = total - bavail*bsize, so reserved blocks count as used.
function statfsUsage(fsStats: { bsize: number; blocks: number; bavail: number }): {
  readonly totalBytes: bigint;
  readonly availableBytes: bigint;
  readonly usedBytes: bigint;
} {
  const bsize = BigInt(Math.max(1, Number(fsStats.bsize)));
  const blocks = BigInt(Math.max(0, Number(fsStats.blocks)));
  const bavail = BigInt(Math.max(0, Number(fsStats.bavail)));
  const clampedAvail = bavail > blocks ? blocks : bavail;
  const totalBytes = blocks * bsize;
  const availableBytes = clampedAvail * bsize;
  const usedBytes = totalBytes >= availableBytes ? totalBytes - availableBytes : 0n;
  return { totalBytes, availableBytes, usedBytes };
}

export interface LinuxSystemHostAdapterOptions {
  readonly storagePath?: string;
  readonly fallbackStoragePath?: string;
  readonly diskPaths?: Partial<Record<HostDiskPath, string>>;
  readonly runtimeDirPath?: string;
  readonly dockerSocketPath?: string;
  readonly procStatPath?: string;
  readonly procMeminfoPath?: string;
  readonly procMountsPath?: string;
  readonly cgroupControllersPath?: string;
  readonly dockerDaemonJsonPath?: string;
  readonly dockerDataRoot?: string;
  readonly xfsQuotaPaths?: readonly string[];
  readonly nftablesRulesetPath?: string;
  readonly nftablesInstalledPath?: string;
  readonly expectedRulesetSha256?: string;
  readonly cpuSampleDelayMs?: number;
  readonly requireProvisionedDirectories?: boolean;
  readonly allowUnprivilegedVerifyFallback?: boolean;
  readonly execFileRunner?: ExecFileRunner;
  readonly hostJobTriggerDir?: string;
  readonly rebootRequiredPath?: string;
  readonly aptListsDir?: string;
  readonly unattendedUpgradePath?: string;
  readonly wgInterfaceName?: string;
  readonly wgPrivateKeyPath?: string;
  readonly wgRuntimeDir?: string;
  readonly edgeWgTempRoot?: string;
  readonly workerModeMarkerPath?: string;
  readonly decommissionUnitPath?: string;
  readonly decommissionTriggerPath?: string;
}

export class LinuxSystemHostAdapter implements HostAgentPort {
  public readonly isRuntimeAvailable = true;

  private readonly storagePath: string;
  private readonly fallbackStoragePath: string;
  private readonly diskPaths: Record<HostDiskPath, string>;
  private readonly runtimeDirPath: string;
  private readonly dockerSocketPath: string;
  private readonly procStatPath: string;
  private readonly procMeminfoPath: string;
  private readonly procMountsPath: string;
  private readonly cgroupControllersPath: string;
  private readonly dockerDaemonJsonPath: string;
  private readonly dockerDataRoot: string;
  private readonly xfsQuotaPaths: readonly string[];
  private readonly nftablesRulesetPath: string;
  private readonly nftablesInstalledPath: string;
  private readonly expectedRulesetSha256: string;
  private readonly cpuSampleDelayMs: number;
  private readonly requireProvisionedDirectories: boolean;
  private readonly allowUnprivilegedVerifyFallback: boolean;
  private readonly execFileRunner: ExecFileRunner;
  private readonly hostJobTriggerDir: string;
  private readonly rebootRequiredPath: string;
  private readonly aptListsDir: string;
  private readonly unattendedUpgradePath: string;
  private readonly wgInterfaceName: string;
  private readonly wgPrivateKeyPath: string;
  private readonly wgRuntimeDir: string;
  private readonly edgeWgTempRoot: string | undefined;
  private readonly workerModeMarkerPath: string;
  private readonly decommissionUnitPath: string;
  private readonly decommissionTriggerPath: string;
  private readonly wgReconcileQueues = new Map<string, Promise<void>>();
  private lastCpuSample: CpuTickSample | null = null;

  public constructor(options?: LinuxSystemHostAdapterOptions) {
    this.storagePath = options?.storagePath ?? "/var/lib/hosting-panel";
    this.fallbackStoragePath = options?.fallbackStoragePath ?? "/";
    this.diskPaths = {
      panel_data: this.storagePath,
      docker_data: "/var/lib/docker",
      database_data: "/var/lib/postgresql",
      root: "/",
      ...options?.diskPaths,
    };
    this.runtimeDirPath = options?.runtimeDirPath ?? "/run/hosting-panel";
    this.dockerSocketPath = options?.dockerSocketPath ?? "/var/run/docker.sock";
    this.procStatPath = options?.procStatPath ?? "/proc/stat";
    this.procMeminfoPath = options?.procMeminfoPath ?? "/proc/meminfo";
    this.procMountsPath = options?.procMountsPath ?? "/proc/mounts";
    this.cgroupControllersPath =
      options?.cgroupControllersPath ?? "/sys/fs/cgroup/cgroup.controllers";
    this.dockerDaemonJsonPath = options?.dockerDaemonJsonPath ?? "/etc/docker/daemon.json";
    this.dockerDataRoot =
      options?.dockerDataRoot?.trim() ||
      process.env.HP_DOCKER_DATA_ROOT?.trim() ||
      DEFAULT_DOCKER_DATA_ROOT;
    this.xfsQuotaPaths = options?.xfsQuotaPaths ?? DEFAULT_XFS_QUOTA_PATHS;
    this.nftablesRulesetPath =
      options?.nftablesRulesetPath ?? resolveDefaultNftablesRulesetPath();
    this.nftablesInstalledPath = options?.nftablesInstalledPath ?? INSTALLED_NFTABLES_RULESET_PATH;
    this.expectedRulesetSha256 =
      options?.expectedRulesetSha256 ?? DEDICATED_NFTABLES_RULESET_SHA256;
    this.cpuSampleDelayMs = options?.cpuSampleDelayMs ?? 20;
    this.requireProvisionedDirectories = options?.requireProvisionedDirectories ?? false;
    this.allowUnprivilegedVerifyFallback = options?.allowUnprivilegedVerifyFallback ?? true;
    this.execFileRunner = options?.execFileRunner ?? runAllowlistedBinary;
    this.hostJobTriggerDir = options?.hostJobTriggerDir ?? HOST_JOB_TRIGGER_DIR;
    this.rebootRequiredPath = options?.rebootRequiredPath ?? "/run/reboot-required";
    this.aptListsDir = options?.aptListsDir ?? "/var/lib/apt/lists";
    this.unattendedUpgradePath = options?.unattendedUpgradePath ?? "/usr/bin/unattended-upgrade";
    this.wgInterfaceName = assertSafeWireguardInterfaceName(
      options?.wgInterfaceName ?? DEFAULT_WIREGUARD_INTERFACE_NAME,
    );
    this.wgPrivateKeyPath = options?.wgPrivateKeyPath ?? "/etc/hosting-panel/wg.key";
    this.wgRuntimeDir = options?.wgRuntimeDir ?? "/run/hosting-panel";
    this.edgeWgTempRoot = options?.edgeWgTempRoot;
    this.workerModeMarkerPath = options?.workerModeMarkerPath ?? "/etc/hosting-panel/worker-mode";
    this.decommissionUnitPath =
      options?.decommissionUnitPath ?? "/etc/systemd/system/hp-worker-decommission.path";
    this.decommissionTriggerPath =
      options?.decommissionTriggerPath ?? "/run/hosting-panel/host-jobs/hp-worker-decommission";
  }

  public async checkHealth(): Promise<HostAgentHealthResponse> {
    return HostAgentHealthResponseSchema.parse({
      component: "host_agent",
      status: "online",
      version: HOST_AGENT_VERSION,
      runtimeBackend: "linux-systemd",
      checkedAt: new Date().toISOString(),
    });
  }

  private async sampleCpuUsagePercent(): Promise<number> {
    try {
      const firstRaw = await readFile(this.procStatPath, "utf8");
      const first = parseProcStatCpuLine(firstRaw);
      if (!first) {
        return 0;
      }

      if (this.cpuSampleDelayMs > 0) {
        await delay(this.cpuSampleDelayMs);
      }

      const secondRaw = await readFile(this.procStatPath, "utf8");
      const second = parseProcStatCpuLine(secondRaw);
      if (!second) {
        return 0;
      }

      let usage: number;
      if (second.total > first.total) {
        usage = computeCpuUsageFromSamples(first, second);
      } else if (this.lastCpuSample && second.total > this.lastCpuSample.total) {
        usage = computeCpuUsageFromSamples(this.lastCpuSample, second);
      } else {
        usage = computeCpuUsageFromSamples(first, second);
      }

      this.lastCpuSample = second;
      return usage;
    } catch {
      return 0;
    }
  }

  private async readMemoryUsage(): Promise<{
    readonly totalBytes: bigint;
    readonly availableBytes: bigint;
    readonly usedBytes: bigint;
  }> {
    try {
      const raw = await readFile(this.procMeminfoPath, "utf8");
      const parsed = parseProcMeminfoBytes(raw);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Fallback to Node os memory primitives on non-Linux environments
    }

    const totalBytes = BigInt(Math.max(0, os.totalmem()));
    const availableBytes = BigInt(Math.max(0, Math.min(os.totalmem(), os.freemem())));
    const usedBytes = totalBytes >= availableBytes ? totalBytes - availableBytes : 0n;
    return {
      totalBytes,
      availableBytes,
      usedBytes,
    };
  }

  private async readStorageUsage(): Promise<{
    readonly totalBytes: bigint;
    readonly availableBytes: bigint;
    readonly usedBytes: bigint;
    readonly resolvedTargetPath: string;
  }> {
    let targetPath = this.storagePath;
    let fsStats;
    try {
      fsStats = await statfs(targetPath);
    } catch {
      targetPath = this.fallbackStoragePath;
      fsStats = await statfs(targetPath);
    }

    return { ...statfsUsage(fsStats), resolvedTargetPath: targetPath };
  }

  // One row per filesystem, in order of first appearance; a place that cannot be read is skipped.
  private async readDisks(): Promise<HostDisk[]> {
    const rows: { dev: number; paths: HostDiskPath[]; usedBytes: string; totalBytes: string }[] = [];
    for (const name of HOST_DISK_PATHS) {
      try {
        const { dev } = await stat(this.diskPaths[name]);
        const row = rows.find((r) => r.dev === dev);
        if (row) {
          row.paths.push(name);
          continue;
        }
        const usage = statfsUsage(await statfs(this.diskPaths[name]));
        rows.push({
          dev,
          paths: [name],
          usedBytes: usage.usedBytes.toString(),
          totalBytes: usage.totalBytes.toString(),
        });
      } catch {
        // Missing or unreadable place: no row.
      }
    }
    return rows.map(({ paths, usedBytes, totalBytes }) => ({ paths, usedBytes, totalBytes }));
  }

  private async isDockerSocketPresent(): Promise<boolean> {
    try {
      const sockStat = await stat(this.dockerSocketPath);
      return sockStat.isSocket();
    } catch {
      return false;
    }
  }

  private async readKernelRelease(): Promise<string> {
    try {
      const { stdout } = await this.execFileRunner("/usr/bin/uname", ["-r"]);
      const trimmed = stdout.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    } catch {
      // Fallback to os.release()
    }
    return os.release();
  }

  private async resolveNftBinaryPath(): Promise<AllowedLinuxBinary> {
    const candidates: readonly AllowedLinuxBinary[] = ["/usr/sbin/nft", "/usr/bin/nft"];
    for (const candidate of candidates) {
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try next allowlisted path
      }
    }
    return "/usr/sbin/nft";
  }

  public async getHostTelemetry(hostId: string): Promise<HostTelemetry | null> {
    if (!hostId || hostId.trim().length === 0) {
      throw new Error("hostId must not be empty");
    }

    const [cpuUsagePercent, memory, storage, dockerEngineReachable, disks] = await Promise.all([
      this.sampleCpuUsagePercent(),
      this.readMemoryUsage(),
      this.readStorageUsage(),
      this.isDockerSocketPresent(),
      this.readDisks(),
    ]);

    const wire = HostTelemetryWireSchema.parse({
      hostId: hostId.trim(),
      cpuUsagePercent,
      memoryUsedBytes: memory.usedBytes.toString(),
      memoryTotalBytes: memory.totalBytes.toString(),
      storageUsedBytes: storage.usedBytes.toString(),
      storageTotalBytes: storage.totalBytes.toString(),
      uptimeSeconds: Math.max(0, Math.floor(os.uptime())),
      kernelVersion: os.release(),
      dockerEngineReachable,
      collectedAt: new Date().toISOString(),
      disks,
    });

    return wire;
  }

  public async executeMaintenance(
    command: ApprovedHostMaintenanceCommand,
  ): Promise<HostMaintenanceResult> {
    const approved = createApprovedHostMaintenanceCommand({
      hostId: command.hostId,
      action: command.action,
      reason: command.reason,
    });

    const operationId = `op_maint_${randomUUID()}`;

    if (approved.action === "collect_diagnostics") {
      const [memory, storage, kernelRelease, cgroupV2Unified] = await Promise.all([
        this.readMemoryUsage(),
        this.readStorageUsage(),
        this.readKernelRelease(),
        access(this.cgroupControllersPath, fsConstants.R_OK)
          .then(() => true)
          .catch(() => false),
      ]);

      let dfVerified: boolean;
      try {
        const dfRes = await this.execFileRunner("/usr/bin/df", [
          "-P",
          "-B1",
          storage.resolvedTargetPath,
        ]);
        dfVerified = dfRes.stdout.trim().split("\n").length >= 2;
      } catch {
        dfVerified = false;
      }

      const [load1m = 0, load5m = 0, load15m = 0] = os.loadavg();
      const summary = redactSensitiveValue({
        action: approved.action,
        loadAverage: {
          oneMinute: Number(load1m.toFixed(2)),
          fiveMinutes: Number(load5m.toFixed(2)),
          fifteenMinutes: Number(load15m.toFixed(2)),
        },
        memory: {
          totalBytes: memory.totalBytes.toString(),
          availableBytes: memory.availableBytes.toString(),
          usedBytes: memory.usedBytes.toString(),
        },
        storage: {
          totalBytes: storage.totalBytes.toString(),
          availableBytes: storage.availableBytes.toString(),
          usedBytes: storage.usedBytes.toString(),
          dfProbeSucceeded: dfVerified,
        },
        cgroupV2Unified,
        kernelRelease,
        uptimeSeconds: Math.max(0, Math.floor(os.uptime())),
        collectedAt: new Date().toISOString(),
      });

      return {
        operationId,
        hostId: approved.hostId,
        action: approved.action,
        status: "succeeded",
        output: JSON.stringify(summary),
      };
    }

    if (approved.action === "verify_storage_posture") {
      const targets = [
        { target: "data_directory", targetPath: this.storagePath },
        { target: "runtime_directory", targetPath: this.runtimeDirPath },
      ] as const;

      const targetReports: Array<Record<string, unknown>> = [];
      let allProvisionedAndCompliant = true;

      for (const entry of targets) {
        try {
          const [dirStat, dirFs] = await Promise.all([
            stat(entry.targetPath),
            statfs(entry.targetPath),
          ]);
          const modeOctal = dirStat.mode & 0o777;
          // The runtime dir is group-writable (3770 root:hp-ipc) so the daemons can create their sockets.
          const permissionsCompliant =
            dirStat.isDirectory() &&
            (modeOctal === 0o750 ||
              modeOctal === 0o700 ||
              (entry.target === "runtime_directory" && modeOctal === 0o770));
          const bsize = BigInt(Math.max(1, Number(dirFs.bsize)));
          const availableBytes = BigInt(Math.max(0, Number(dirFs.bavail))) * bsize;
          const totalBytes = BigInt(Math.max(0, Number(dirFs.blocks))) * bsize;

          if (!permissionsCompliant || availableBytes <= 0n) {
            allProvisionedAndCompliant = false;
          }

          targetReports.push({
            target: entry.target,
            provisioned: true,
            modeOctal: `0${modeOctal.toString(8)}`,
            permissionsCompliant,
            availableBytes: availableBytes.toString(),
            totalBytes: totalBytes.toString(),
          });
        } catch {
          allProvisionedAndCompliant = false;
          const fallbackStorage = await this.readStorageUsage();
          targetReports.push({
            target: entry.target,
            provisioned: false,
            modeOctal: null,
            permissionsCompliant: false,
            availableBytes: fallbackStorage.availableBytes.toString(),
            totalBytes: fallbackStorage.totalBytes.toString(),
          });
        }
      }

      const status =
        this.requireProvisionedDirectories && !allProvisionedAndCompliant
          ? "failed"
          : "succeeded";

      const postureSummary = redactSensitiveValue({
        action: approved.action,
        allProvisionedAndCompliant,
        targets: targetReports,
        checkedAt: new Date().toISOString(),
      });

      return {
        operationId,
        hostId: approved.hostId,
        action: approved.action,
        status,
        output: JSON.stringify(postureSummary),
      };
    }

    // refresh_host_inventory
    const [memory, storage, kernelRelease] = await Promise.all([
      this.readMemoryUsage(),
      this.readStorageUsage(),
      this.readKernelRelease(),
    ]);
    const logicalCpus = Math.max(1, os.cpus().length);

    const inventorySummary = redactSensitiveValue({
      action: approved.action,
      logicalCpus,
      totalCpuMilli: logicalCpus * 1000,
      totalMemoryBytes: memory.totalBytes.toString(),
      totalStorageBytes: storage.totalBytes.toString(),
      architecture: os.arch(),
      kernelRelease,
      refreshedAt: new Date().toISOString(),
    });

    return {
      operationId,
      hostId: approved.hostId,
      action: approved.action,
      status: "succeeded",
      output: JSON.stringify(inventorySummary),
    };
  }

  public async executeSecurityPolicy(
    command: ApprovedHostSecurityCommand,
  ): Promise<HostSecurityResult> {
    const approved = createApprovedHostSecurityCommand({
      hostId: command.hostId,
      policyRef: command.policyRef,
      reason: command.reason,
    });

    // Mandatory SHA-256 integrity verification BEFORE invoking nft
    const verifiedRuleset = await verifyStaticNftablesRuleset(
      this.nftablesRulesetPath,
      this.expectedRulesetSha256,
    );

    const operationId = `op_sec_${randomUUID()}`;
    if (!(await this.firewallInstalled())) {
      return {
        operationId,
        hostId: approved.hostId,
        policyRef: approved.policyRef,
        status: "failed",
        output: JSON.stringify({
          policyRef: approved.policyRef,
          rulesetId: verifiedRuleset.rulesetId,
          rulesetSha256Verified: true,
          reason: "panel firewall not installed on this server",
          checkedAt: new Date().toISOString(),
        }),
      };
    }
    const nftBinary = await this.resolveNftBinaryPath();

    if (approved.policyRef === "verify_baseline_firewall") {
      try {
        await this.execFileRunner(nftBinary, ["-c", "-f", this.nftablesRulesetPath]);
        const output = redactSensitiveValue({
          policyRef: approved.policyRef,
          rulesetId: verifiedRuleset.rulesetId,
          rulesetSha256: verifiedRuleset.sha256,
          rulesetSha256Verified: true,
          kernelDryRunVerified: true,
          checkedAt: new Date().toISOString(),
        });
        return {
          operationId,
          hostId: approved.hostId,
          policyRef: approved.policyRef,
          status: "succeeded",
          output: JSON.stringify(output),
        };
      } catch (err) {
        if (this.allowUnprivilegedVerifyFallback && isMissingCapNetAdminError(err)) {
          const nftBinaryPresent = await access(nftBinary, fsConstants.X_OK)
            .then(() => true)
            .catch(() => false);
          const output = redactSensitiveValue({
            policyRef: approved.policyRef,
            rulesetId: verifiedRuleset.rulesetId,
            rulesetSha256: verifiedRuleset.sha256,
            rulesetSha256Verified: true,
            nftBinaryPresent,
            kernelDryRunVerified: false,
            kernelCheckNote: "unprivileged_cap_net_admin_unavailable",
            checkedAt: new Date().toISOString(),
          });
          return {
            operationId,
            hostId: approved.hostId,
            policyRef: approved.policyRef,
            status: nftBinaryPresent ? "succeeded" : "failed",
            output: JSON.stringify(output),
          };
        }

        const failureOutput = redactSensitiveValue({
          policyRef: approved.policyRef,
          rulesetId: verifiedRuleset.rulesetId,
          rulesetSha256Verified: true,
          kernelDryRunVerified: false,
          reason: "nftables syntax or kernel check failed",
          checkedAt: new Date().toISOString(),
        });
        return {
          operationId,
          hostId: approved.hostId,
          policyRef: approved.policyRef,
          status: "failed",
          output: JSON.stringify(failureOutput),
        };
      }
    }

    // apply_dedicated_nftables_22_80_443
    try {
      await this.execFileRunner(nftBinary, ["-f", this.nftablesRulesetPath]);
      const output = redactSensitiveValue({
        policyRef: approved.policyRef,
        rulesetId: verifiedRuleset.rulesetId,
        rulesetSha256: verifiedRuleset.sha256,
        rulesetSha256Verified: true,
        applied: true,
        appliedAt: new Date().toISOString(),
      });
      return {
        operationId,
        hostId: approved.hostId,
        policyRef: approved.policyRef,
        status: "succeeded",
        output: JSON.stringify(output),
      };
    } catch (err) {
      const missingCap = isMissingCapNetAdminError(err);
      const failureOutput = redactSensitiveValue({
        policyRef: approved.policyRef,
        rulesetId: verifiedRuleset.rulesetId,
        rulesetSha256Verified: true,
        applied: false,
        reason: missingCap
          ? "CAP_NET_ADMIN capability is required to apply nftables ruleset"
          : "nftables ruleset application failed",
        checkedAt: new Date().toISOString(),
      });
      return {
        operationId,
        hostId: approved.hostId,
        policyRef: approved.policyRef,
        status: "failed",
        output: JSON.stringify(failureOutput),
      };
    }
  }

  /** Runs a tool; any failure but a policy refusal becomes the fixed sentence. */
  private async runTool(binary: AllowedLinuxBinary, args: readonly string[], options?: RunOptions): Promise<string> {
    try {
      return (await this.execFileRunner(binary, args, options)).stdout;
    } catch (err) {
      if (err instanceof HostPolicyDeniedError) throw err;
      throw hostToolFailed();
    }
  }

  /** True only when the installer's boot copy of the ruleset is a file (R202 1.2). */
  private firewallInstalled(): Promise<boolean> {
    return stat(this.nftablesInstalledPath).then((s) => s.isFile(), () => false);
  }

  public async readFirewall(): Promise<HostFirewallState> {
    const readAt = new Date().toISOString();
    if (!(await this.firewallInstalled()))
      return { baseRules: "unmanaged", openedPorts: [], blockedV4: [], blockedV6: [], readAt };
    try {
      const { stdout } = await this.execFileRunner(await this.resolveNftBinaryPath(), NFT_LIST_FORM);
      return { ...parseFirewallListing(stdout), readAt };
    } catch (err) {
      if (err instanceof HostPolicyDeniedError || (err as { code?: unknown }).code === "NOT_SUPPORTED") throw err;
      // nft answers a missing table with ENOENT text; only that case is "absent".
      if (/No such file or directory/.test(String((err as { stderr?: unknown }).stderr ?? "")))
        return { baseRules: "absent", openedPorts: [], blockedV4: [], blockedV6: [], readAt };
      throw hostToolFailed();
    }
  }

  public async replaceFirewallSets(sets: HostFirewallSets): Promise<HostFirewallState> {
    const valid = validateFirewallSets(sets);
    if ((await this.readFirewall()).baseRules !== "current")
      throw hostAgentError("RESOURCE_LOCKED", "Firewall base rules are not current");
    // nft refuses "-f -" when stdin is the socket Node gives a child ("Not a regular file"), so the
    // one-transaction program goes to a 0600 file in a fresh 0700 folder (the unit's PrivateTmp).
    const programDir = await mkdtemp(join(os.tmpdir(), "hp-nft-"));
    try {
      const programPath = join(programDir, "sets.nft");
      await writeFile(programPath, buildFirewallSetsProgram(valid), { mode: 0o600, flag: "wx" });
      await this.runTool(await this.resolveNftBinaryPath(), ["-f", programPath]);
    } finally {
      await rm(programDir, { recursive: true, force: true });
    }
    return this.readFirewall();
  }

  public async readHostServices(): Promise<readonly HostServiceState[]> {
    return parseHostServices(await this.runTool("/usr/bin/systemctl", SYSTEMCTL_SERVICES_FORM));
  }

  public async readHostJournal(unit: HostJournalUnit, lines: number): Promise<readonly HostJournalLine[]> {
    if (!(HOST_JOURNAL_UNITS as readonly string[]).includes(unit) || !Number.isInteger(lines) || lines < 1 || lines > HOST_JOURNAL_MAX_LINES)
      throw new HostPolicyDeniedError("Journal request refused");
    return parseJournalJson(await this.runTool("/usr/bin/journalctl", journalctlForm(unit, String(lines)), { maxBuffer: 10 * 1024 * 1024 }));
  }

  public async readOsPackages(): Promise<HostOsPackages> {
    const packages = parseAptUpgradeSimulation(await this.runTool("/usr/bin/apt-get", ["-s", "upgrade"], { maxBuffer: 1024 * 1024 }));
    const [rebootRequired, canUpgrade, listsReadAt] = await Promise.all([
      access(this.rebootRequiredPath).then(() => true, () => false),
      access(this.unattendedUpgradePath, fsConstants.X_OK).then(() => true, () => false),
      this.newestAptListTime(),
    ]);
    return { packages, rebootRequired, canUpgrade, listsReadAt };
  }

  /** Newest mtime of a regular file in the apt lists directory, or null. */
  private async newestAptListTime(): Promise<string | null> {
    const entries = await readdir(this.aptListsDir, { withFileTypes: true }).catch(() => []);
    let newest = 0;
    for (const e of entries) {
      if (!e.isFile()) continue;
      // apt-get update may remove a list between readdir and stat: that file is skipped.
      const st = await stat(join(this.aptListsDir, e.name)).catch((err: unknown) => {
        if ((err as { code?: unknown }).code === "ENOENT") return null;
        throw err;
      });
      if (st) newest = Math.max(newest, st.mtimeMs);
    }
    return newest > 0 ? new Date(newest).toISOString() : null;
  }

  private assertHostJob(job: HostJob): void {
    if (!(HOST_JOBS as readonly string[]).includes(job)) throw new HostPolicyDeniedError("Host job refused");
  }

  private async readJobBlocks(job: HostJob): Promise<Map<string, Record<string, string>>> {
    return parseSystemctlShow(await this.runTool("/usr/bin/systemctl", systemctlJobForm(HOST_JOB_UNITS[job])));
  }

  private triggerExists(job: HostJob): Promise<boolean> {
    return access(join(this.hostJobTriggerDir, HOST_JOB_UNITS[job])).then(() => true, () => false);
  }

  /** On the job calls only missing units are NOT_SUPPORTED; any other tool failure is retryable (R203 1.2). */
  private async jobRead<T>(read: Promise<T>): Promise<T> {
    try {
      return await read;
    } catch (err) {
      if (err instanceof HostPolicyDeniedError || (err as Error).message === HOST_JOB_UNITS_MISSING) throw err;
      throw hostAgentError("HOST_AGENT_UNAVAILABLE", HOST_TOOL_FAILED);
    }
  }

  public async requestHostJob(job: HostJob): Promise<HostJobState> {
    this.assertHostJob(job);
    const blocks = await this.jobRead(this.readJobBlocks(job));
    const trigger = join(this.hostJobTriggerDir, HOST_JOB_UNITS[job]);
    // R198 2.4: a file no active path unit watches would wait forever; remove it.
    if (blocks.get(`${HOST_JOB_UNITS[job]}.path`)?.ActiveState !== "active") {
      await rm(trigger, { force: true });
      throw hostAgentError("NOT_SUPPORTED", HOST_JOB_UNITS_MISSING);
    }
    if ((await this.jobRead(this.triggerExists(job).then((t) => hostJobState(job, blocks, t)))).state === "running")
      throw hostAgentError("RESOURCE_LOCKED", HOST_JOB_RUNNING);
    try {
      await writeFile(trigger, "", { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as { code?: unknown }).code === "EEXIST") throw hostAgentError("RESOURCE_LOCKED", HOST_JOB_RUNNING);
      throw hostToolFailed();
    }
    // R203 1.1: root's unit may already run; a read here that failed would say "not started".
    return hostJobState(job, blocks, true);
  }

  public async readHostJob(job: HostJob): Promise<HostJobState> {
    this.assertHostJob(job);
    return this.jobRead(this.readJobBlocks(job).then(async (blocks) => hostJobState(job, blocks, await this.triggerExists(job))));
  }

  private async readOptionalUtf8(filePath: string): Promise<string | null> {
    try {
      return await readFile(filePath, "utf8");
    } catch {
      return null;
    }
  }

  private async isXfsQuotaBinaryPresent(): Promise<boolean> {
    for (const candidate of this.xfsQuotaPaths) {
      try {
        await access(candidate, fsConstants.X_OK);
        return true;
      } catch {
        // Try next candidate path
      }
    }
    return false;
  }

  private async isNftablesBaselinePresent(): Promise<boolean> {
    try {
      const firewall = await this.readFirewall();
      return firewall.baseRules === "current";
    } catch {
      return false;
    }
  }

  public async getSharedReadiness(): Promise<SharedReadinessReport> {
    const [
      procMountsContent,
      cgroupControllersContent,
      dockerDaemonJsonContent,
      xfsQuotaBinaryPresent,
      nftablesTablePresent,
      dockerSocketPresent,
    ] = await Promise.all([
      this.readOptionalUtf8(this.procMountsPath),
      this.readOptionalUtf8(this.cgroupControllersPath),
      this.readOptionalUtf8(this.dockerDaemonJsonPath),
      this.isXfsQuotaBinaryPresent(),
      this.isNftablesBaselinePresent(),
      this.isDockerSocketPresent(),
    ]);

    return buildSharedReadinessReport({
      procMountsContent,
      dockerDataRoot: this.dockerDataRoot,
      xfsQuotaBinaryPresent,
      cgroupControllersContent,
      dockerDaemonJsonContent,
      nftablesTablePresent,
      dockerSocketPresent,
    });
  }

  private async runSerializedWireguardReconcile<T>(
    interfaceName: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.wgReconcileQueues.get(interfaceName) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = previous.then(() => current);
    this.wgReconcileQueues.set(interfaceName, nextTail);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.wgReconcileQueues.get(interfaceName) === nextTail) {
        this.wgReconcileQueues.delete(interfaceName);
      }
    }
  }

  private async reconcileEdgeWgFirewall(
    edgeWgProgram: string,
  ): Promise<
    | { readonly status: "applied" | "skipped_no_worker_table" }
    | { readonly status: "failed"; readonly message: string }
  > {
    const nftBinary = await this.resolveNftBinaryPath();
    try {
      await this.execFileRunner(nftBinary, NFT_WORKER_LIST_FORM);
    } catch (err) {
      if (err instanceof HostPolicyDeniedError) {
        throw err;
      }
      if (/No such file or directory/.test(String((err as { stderr?: unknown }).stderr ?? ""))) {
        return { status: "skipped_no_worker_table" };
      }
      return {
        status: "failed",
        message: isMissingCapNetAdminError(err)
          ? "CAP_NET_ADMIN capability is required to inspect worker firewall table."
          : "Failed to inspect worker firewall table for Edge WireGuard allowlist.",
      };
    }

    // Use a private 0700 temp directory per apply (matching replaceFirewallSets) to avoid predictable paths.
    let programDir: string | null = null;
    try {
      programDir = await mkdtemp(join(this.edgeWgTempRoot ?? os.tmpdir(), "hp-edge-wg-"));
      const programPath = join(programDir, "hp-edge-wg.nft");
      await writeFile(programPath, edgeWgProgram, { mode: 0o600, flag: "wx" });
      await this.execFileRunner(nftBinary, ["-c", "-f", programPath]);
      await this.execFileRunner(nftBinary, ["-f", programPath]);
      return { status: "applied" };
    } catch (err) {
      if (err instanceof HostPolicyDeniedError) {
        throw err;
      }
      return {
        status: "failed",
        message: isMissingCapNetAdminError(err)
          ? "CAP_NET_ADMIN capability is required to reconcile Edge WireGuard firewall allowlist."
          : "Failed to reconcile Edge WireGuard firewall allowlist.",
      };
    } finally {
      if (programDir !== null) {
        await rm(programDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  public async probeWireguardPeers(): Promise<WireguardPeersProbeResult> {
    const interfaceName = this.wgInterfaceName;
    const sampledAt = new Date().toISOString();
    const probe = await probeWireguardInterface(interfaceName, this.execFileRunner);
    return WireguardPeersProbeResultSchema.parse({
      available: probe.available,
      interfaceName,
      sampledAt,
      peers: probe.peers.map((peer) => ({
        publicKey: peer.publicKey,
        endpoint: peer.endpoint,
        allowedIps: [...peer.allowedIps],
        latestHandshakeEpoch: peer.latestHandshakeEpoch,
        rxBytes: peer.rxBytes,
        txBytes: peer.txBytes,
      })),
    });
  }

  public async reconcileWireguardMesh(
    request: WireguardReconcileIpcRequest,
  ): Promise<WireguardReconcileIpcResult> {
    // Fail fast on non-private/malformed Edge WireGuard IPs with coded VALIDATION_ERROR before any I/O.
    const edgeWgProgram =
      request.edgeUpstreamAllowedIps !== undefined
        ? buildEdgeWgAllowlistNftProgram(request.edgeUpstreamAllowedIps)
        : null;
    const parsed = WireguardReconcileIpcRequestSchema.parse(request);
    return this.runSerializedWireguardReconcile(parsed.interfaceName, async () => {
      const probe = await probeWireguardInterface(parsed.interfaceName, this.execFileRunner);

      let rawPrivateKey: string;
      try {
        rawPrivateKey = await readFile(this.wgPrivateKeyPath, "utf8");
      } catch (err) {
        if ((err as { code?: unknown }).code === "ENOENT") {
          return WireguardReconcileIpcResultSchema.parse({
            interfaceName: parsed.interfaceName,
            applied: false,
            peerCount: parsed.peers.length,
            activePeerCount: 0,
            status: "skipped_no_wg",
            message: "WireGuard private key is not present on this host.",
          });
        }
        return WireguardReconcileIpcResultSchema.parse({
          interfaceName: parsed.interfaceName,
          applied: false,
          peerCount: parsed.peers.length,
          activePeerCount: 0,
          status: "failed",
          message: "Unable to read local WireGuard private key on this host.",
        });
      }

      if (!probe.available) {
        return WireguardReconcileIpcResultSchema.parse({
          interfaceName: parsed.interfaceName,
          applied: false,
          peerCount: parsed.peers.length,
          activePeerCount: 0,
          status: "skipped_no_wg",
          message: `WireGuard interface ${parsed.interfaceName} is not active on this host.`,
        });
      }

      const syncconfText = buildWireguardInterfaceConfig({
        interfaceName: parsed.interfaceName,
        addressCidr: parsed.addressCidr,
        privateKey: rawPrivateKey.trim(),
        listenPort: parsed.listenPort,
        mtu: parsed.mtu,
        mode: "syncconf",
        peers: parsed.peers.map((peer) => ({
          publicKey: peer.publicKey,
          allowedIps: peer.allowedIps,
          endpoint: peer.endpoint ?? undefined,
          persistentKeepalive: peer.persistentKeepalive ?? undefined,
        })),
      });

      const syncconfPath = join(this.wgRuntimeDir, `${parsed.interfaceName}.syncconf`);
      try {
        await mkdir(this.wgRuntimeDir, { recursive: true, mode: 0o750 });
        await rm(syncconfPath, { force: true });
        await writeFile(syncconfPath, syncconfText, { mode: 0o600, flag: "wx" });
        await this.execFileRunner("/usr/bin/wg", ["syncconf", parsed.interfaceName, syncconfPath]);
      } catch (err) {
        if (err instanceof HostPolicyDeniedError) {
          throw err;
        }
        const errCode = (err as { code?: unknown }).code;
        const killed = (err as { killed?: unknown }).killed === true;
        const reason = isMissingCapNetAdminError(err)
          ? "CAP_NET_ADMIN capability is required to synchronize WireGuard interface."
          : errCode === "ENOENT"
            ? "WireGuard binary is not available on this host."
            : killed || errCode === "ETIMEDOUT"
              ? "WireGuard syncconf command timed out."
              : "WireGuard syncconf failed to apply peer configuration.";
        return WireguardReconcileIpcResultSchema.parse({
          interfaceName: parsed.interfaceName,
          applied: false,
          peerCount: parsed.peers.length,
          activePeerCount: 0,
          status: "failed",
          message: reason,
        });
      } finally {
        await rm(syncconfPath, { force: true }).catch(() => undefined);
      }

      const afterProbe = await probeWireguardInterface(parsed.interfaceName, this.execFileRunner);
      const activePeerCount = afterProbe.peers.filter((p) => p.latestHandshakeEpoch > 0).length;
      let edgeFirewallStatus: "applied" | "skipped_no_worker_table" | undefined;
      if (edgeWgProgram !== null) {
        const fwResult = await this.reconcileEdgeWgFirewall(edgeWgProgram);
        if (fwResult.status === "failed") {
          return WireguardReconcileIpcResultSchema.parse({
            interfaceName: parsed.interfaceName,
            applied: false,
            peerCount: parsed.peers.length,
            activePeerCount,
            status: "failed",
            message: fwResult.message,
          });
        }
        edgeFirewallStatus = fwResult.status;
      }
      return WireguardReconcileIpcResultSchema.parse({
        interfaceName: parsed.interfaceName,
        applied: true,
        peerCount: parsed.peers.length,
        activePeerCount,
        status: "applied",
        message: `Applied WireGuard peer and ListenPort config live via wg syncconf (interface Address and MTU changes require wg-quick@${parsed.interfaceName} reload).`,
        ...(edgeFirewallStatus !== undefined ? { edgeFirewallStatus } : {}),
      });
    });
  }

  public async decommissionWorkerNode(
    request: DecommissionWorkerIpcRequest,
  ): Promise<DecommissionWorkerIpcResult> {
    const parsed = DecommissionWorkerIpcRequestSchema.parse(request);

    const isWorkerHost = await stat(this.workerModeMarkerPath).then(
      (s) => s.isFile(),
      () => false,
    );
    if (!isWorkerHost) {
      throw new HostPolicyDeniedError(
        "Refusing worker decommission on a non-worker (Control Plane) host",
      );
    }

    const decommissionUnitInstalled = await stat(this.decommissionUnitPath).then(
      (s) => s.isFile(),
      () => false,
    );
    if (!decommissionUnitInstalled) {
      // R198 2.4: never leave an armed trigger file when the path unit is missing.
      await rm(this.decommissionTriggerPath, { force: true }).catch(() => undefined);
      return DecommissionWorkerIpcResultSchema.parse({
        hostId: parsed.hostId,
        accepted: false,
        scheduledUnitsStopped: [],
        message:
          "hp-worker-decommission.path is not active on this host; run the manual cleanup command.",
      });
    }

    let pathUnitActive: boolean;
    try {
      const { stdout } = await this.execFileRunner(
        "/usr/bin/systemctl",
        systemctlJobForm(DECOMMISSION_UNIT_NAME),
      );
      const blocks = parseSystemctlShow(stdout);
      const pathBlock = blocks.get(`${DECOMMISSION_UNIT_NAME}.path`);
      const serviceBlock = blocks.get(`${DECOMMISSION_UNIT_NAME}.service`);
      pathUnitActive =
        pathBlock?.LoadState === "loaded" &&
        pathBlock?.ActiveState === "active" &&
        serviceBlock?.LoadState === "loaded";
    } catch (err) {
      if (err instanceof HostPolicyDeniedError) {
        throw err;
      }
      pathUnitActive = false;
    }

    if (!pathUnitActive) {
      // R198 2.4: a trigger file with no active path unit watching it would arm future startup; remove it.
      await rm(this.decommissionTriggerPath, { force: true }).catch(() => undefined);
      return DecommissionWorkerIpcResultSchema.parse({
        hostId: parsed.hostId,
        accepted: false,
        scheduledUnitsStopped: [],
        message:
          "hp-worker-decommission.path is not active on this host; run the manual cleanup command.",
      });
    }

    const triggerDir = dirname(this.decommissionTriggerPath);
    await mkdir(triggerDir, { recursive: true, mode: 0o700 });
    const tmpPath = join(triggerDir, `.hp-worker-decommission.${randomUUID()}.tmp`);
    try {
      // ADR-0028: host-job trigger files are empty (0 bytes, mode 0600).
      await writeFile(tmpPath, "", { mode: 0o600, flag: "wx" });
      await rename(tmpPath, this.decommissionTriggerPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }

    return DecommissionWorkerIpcResultSchema.parse({
      hostId: parsed.hostId,
      accepted: true,
      scheduledUnitsStopped: [
        "hp-docker-executor.service",
        "hp-host-agent.service",
        "wg-quick@hp-wg0.service",
      ],
      message: "Scheduled asynchronous worker decommission.",
    });
  }
}
