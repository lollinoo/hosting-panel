import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import {
  NODE_PROVISIONING_STEP_KEYS,
  NodeProvisioningJobDtoSchema,
  NodeSshPreflightResultDtoSchema,
  isPublicRoutableIpv4,
  type NodeNetworkExposure,
  type NodeProvisioningJobDto,
  type NodeProvisioningStepDto,
  type NodeProvisioningStepKey,
  type NodeProvisioningStepStatus,
  type NodeSshConnectionInput,
  type NodeSshPreflightRequest,
  type NodeSshPreflightResultDto,
  type NodeWireguardProvisioningStatus,
  type StartNodeSshProvisioningRequest,
} from "@hosting-panel/contracts";
import {
  clusters,
  eq,
  hosts,
  nodeEnrollments,
  nodePools,
  type DatabaseClient,
} from "@hosting-panel/database";
import { Client as Ssh2Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import { TlsPublishService } from "../certificates/tls-publish.service.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeDnsReconcilerService } from "../dns/edge-dns-reconciler.service.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { ControlPlaneBootstrapService } from "./control-plane-bootstrap.service.js";
import { NodeTunnelHubService } from "./node-tunnel-hub.service.js";
import { NodesService } from "./nodes.service.js";
import { resolveAndValidateSshTarget, type SshDnsLookupFn } from "./ssh-target-guard.js";
import { WireguardReconcilerService } from "./wireguard-reconciler.service.js";

export const SSH_TRANSPORT_ADAPTER_TOKEN = Symbol.for(
  "hosting-panel.api.sshTransportAdapter",
);

const MAX_RETAINED_JOBS = 50;
const MAX_LOG_LINES = 250;
const MAX_LOG_LINE_LENGTH = 900;
const SSH_CONNECT_TIMEOUT_MS = 15_000;
const PREFLIGHT_EXEC_TIMEOUT_MS = 20_000;
const BOOTSTRAP_EXEC_TIMEOUT_MS = 12 * 60_000;
const DEFAULT_TUNNEL_WAIT_MS = 45_000;
const DEFAULT_TUNNEL_POLL_MS = 1_000;
const POST_CONNECT_SYNC_TIMEOUT_MS = 2_000;

async function awaitBestEffortWithTimeout(
  work: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const safeWork = work.catch(() => undefined);
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref();
  });
  try {
    await Promise.race([safeWork, timeout]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export interface SshExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SshSessionHandle {
  readonly hostKeyAlgorithm: string;
  readonly hostKeyFingerprintSha256: string;
  exec(
    command: string,
    options?: {
      readonly stdinText?: string;
      readonly timeoutMs?: number;
      readonly onStdoutLine?: (line: string) => void;
      readonly onStderrLine?: (line: string) => void;
    },
  ): Promise<SshExecResult>;
  writeFile(remotePath: string, content: string | Buffer, mode: number): Promise<void>;
  close(): void;
}

export interface SshConnectRequest {
  readonly resolvedIp: string;
  readonly port: number;
  readonly username: string;
  readonly authMode: NodeSshConnectionInput["authMode"];
  readonly sshPassword?: string;
  readonly sshPrivateKey?: string;
  readonly sshPassphrase?: string;
  readonly expectedHostKeyFingerprintSha256?: string;
}

export interface SshTransportAdapter {
  connect(req: SshConnectRequest): Promise<SshSessionHandle>;
}

export interface NodeProvisioningServiceOptions {
  readonly dnsLookup?: SshDnsLookupFn;
  readonly tunnelWaitMs?: number;
  readonly tunnelPollMs?: number;
}

export function computeSshHostKeyFingerprint(keyBlob: Buffer): {
  readonly algorithm: string;
  readonly fingerprintSha256: string;
} {
  let algorithm = "unknown";
  if (keyBlob.length >= 4) {
    const algoLen = keyBlob.readUInt32BE(0);
    if (algoLen > 0 && algoLen <= 64 && keyBlob.length >= 4 + algoLen) {
      algorithm = keyBlob.subarray(4, 4 + algoLen).toString("ascii");
    }
  }
  const digest = createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
  return {
    algorithm,
    fingerprintSha256: `SHA256:${digest}`,
  };
}

function fingerprintsMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual.trim().replace(/=+$/, ""), "utf8");
  const b = Buffer.from(expected.trim().replace(/=+$/, ""), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ANSI_ESCAPE_REGEX = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[A-Za-z]`, "g");

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if ((code >= 0x20 && code !== 0x7f) || code === 0x09) {
      out += input[i]!;
    }
  }
  return out;
}

export function sanitizeProvisioningLogLine(
  rawLine: string,
  secrets: readonly string[],
): string {
  // Strip ANSI escape codes and control characters
  let line = stripControlChars(rawLine.replace(ANSI_ESCAPE_REGEX, "")).trimEnd();

  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      line = line.split(secret).join("[REDACTED]");
    }
  }
  // Redact any inline PEM private key fragments or token flags
  line = line
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/(--token\s+)(\S+)/g, "$1[REDACTED]")
    .replace(/(HP_ENROLLMENT_TOKEN=)(\S+)/g, "$1[REDACTED]");

  if (line.length > MAX_LOG_LINE_LENGTH) {
    line = `${line.slice(0, MAX_LOG_LINE_LENGTH)}...`;
  }
  return line;
}

function createRealSsh2TransportAdapter(): SshTransportAdapter {
  return {
    connect(req: SshConnectRequest): Promise<SshSessionHandle> {
      return new Promise<SshSessionHandle>((resolve, reject) => {
        const client = new Ssh2Client();
        let settled = false;
        let capturedAlgo = "unknown";
        let capturedFp = "";
        let hostKeyMismatch = false;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          client.end();
          reject(err);
        };

        client.once("ready", () => {
          if (settled) return;
          settled = true;
          resolve({
            hostKeyAlgorithm: capturedAlgo,
            hostKeyFingerprintSha256: capturedFp,
            exec(command, options) {
              return new Promise<SshExecResult>((resExec, rejExec) => {
                let done = false;
                let stdout = "";
                let stderr = "";
                let stdoutBuf = "";
                let stderrBuf = "";
                const timer = options?.timeoutMs
                  ? setTimeout(() => {
                      if (done) return;
                      done = true;
                      rejExec(new Error("SSH command execution timed out"));
                    }, options.timeoutMs)
                  : null;
                timer?.unref?.();

                client.exec(command, (execErr, stream) => {
                  if (execErr) {
                    if (timer) clearTimeout(timer);
                    if (!done) {
                      done = true;
                      rejExec(execErr);
                    }
                    return;
                  }

                  const flushLines = (
                    chunkText: string,
                    isErr: boolean,
                  ) => {
                    if (isErr) {
                      stderr += chunkText;
                      stderrBuf += chunkText;
                      const parts = stderrBuf.split(/\r?\n/);
                      stderrBuf = parts.pop() ?? "";
                      for (const line of parts) {
                        options?.onStderrLine?.(line);
                      }
                    } else {
                      stdout += chunkText;
                      stdoutBuf += chunkText;
                      const parts = stdoutBuf.split(/\r?\n/);
                      stdoutBuf = parts.pop() ?? "";
                      for (const line of parts) {
                        options?.onStdoutLine?.(line);
                      }
                    }
                  };

                  stream.on("data", (data: Buffer) => flushLines(data.toString("utf8"), false));
                  stream.stderr.on("data", (data: Buffer) => flushLines(data.toString("utf8"), true));

                  stream.once("close", (code: number | null) => {
                    if (timer) clearTimeout(timer);
                    if (stdoutBuf.length > 0) options?.onStdoutLine?.(stdoutBuf);
                    if (stderrBuf.length > 0) options?.onStderrLine?.(stderrBuf);
                    if (!done) {
                      done = true;
                      resExec({
                        exitCode: typeof code === "number" ? code : 1,
                        stdout,
                        stderr,
                      });
                    }
                  });

                  stream.once("error", (streamErr: Error) => {
                    if (timer) clearTimeout(timer);
                    if (!done) {
                      done = true;
                      rejExec(streamErr);
                    }
                  });

                  if (options?.stdinText !== undefined) {
                    stream.write(options.stdinText);
                    stream.end();
                  }
                });
              });
            },
            writeFile(remotePath, content, mode) {
              return new Promise<void>((resWrite, rejWrite) => {
                client.sftp((sftpErr: Error | undefined, sftp: SFTPWrapper) => {
                  if (sftpErr) {
                    rejWrite(sftpErr);
                    return;
                  }
                  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
                  const ws = sftp.createWriteStream(remotePath, { mode });
                  ws.once("error", (err: Error) => {
                    sftp.end();
                    rejWrite(err);
                  });
                  ws.once("close", () => {
                    sftp.chmod(remotePath, mode, () => {
                      sftp.end();
                      resWrite();
                    });
                  });
                  ws.end(buf);
                });
              });
            },
            close() {
              client.end();
            },
          });
        });

        client.once("error", (err: Error & { level?: string }) => {
          if (hostKeyMismatch) {
            fail(
              new ControlPlaneError(
                "HOST_POLICY_DENIED",
                "SSH host key fingerprint mismatch (possible MITM or host key changed).",
                {
                  details: [
                    {
                      field: "confirmedHostKeyFingerprintSha256",
                      reason: "ssh_host_key_mismatch",
                      message: `Expected ${req.expectedHostKeyFingerprintSha256 ?? ""}, got ${capturedFp}`,
                    },
                  ],
                },
              ),
            );
            return;
          }
          if (err.level === "client-authentication") {
            fail(
              new ControlPlaneError(
                "INVALID_CREDENTIALS",
                "SSH authentication failed on the target node.",
                {
                  details: [
                    {
                      field: "ssh",
                      reason: "ssh_auth_failed",
                      message: "SSH authentication failed.",
                    },
                  ],
                },
              ),
            );
            return;
          }
          fail(
            new ControlPlaneError(
              "HOST_JOB_FAILED",
              `SSH connection failed: ${err.message}`,
              {
                details: [
                  {
                    field: "ssh.host",
                    reason: "ssh_connection_failed",
                    message: "Unable to connect to the target node via SSH.",
                  },
                ],
              },
            ),
          );
        });

        const connectConfig: ConnectConfig = {
          host: req.resolvedIp,
          port: req.port,
          username: req.username,
          readyTimeout: SSH_CONNECT_TIMEOUT_MS,
          hostVerifier: (key: Buffer | string) => {
            const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(key, "binary");
            const info = computeSshHostKeyFingerprint(keyBuf);
            capturedAlgo = info.algorithm;
            capturedFp = info.fingerprintSha256;
            if (req.expectedHostKeyFingerprintSha256) {
              const ok = fingerprintsMatch(
                capturedFp,
                req.expectedHostKeyFingerprintSha256,
              );
              if (!ok) {
                hostKeyMismatch = true;
                return false;
              }
            }
            return true;
          },
          ...(req.authMode === "password"
            ? { password: req.sshPassword }
            : {
                privateKey: req.sshPrivateKey,
                ...(req.sshPassphrase ? { passphrase: req.sshPassphrase } : {}),
              }),
        };

        client.connect(connectConfig);
      });
    },
  };
}

const PREFLIGHT_PROBE_SCRIPT = [
  "set -u",
  'os_id=""; os_ver=""; os_code=""',
  'if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null || true; os_id="${ID:-}"; os_ver="${VERSION_ID:-}"; os_code="${VERSION_CODENAME:-}"; fi',
  'arch="$(uname -m 2>/dev/null || true)"',
  'kern="$(uname -r 2>/dev/null || true)"',
  'hn="$(hostname -f 2>/dev/null || hostname 2>/dev/null || true)"',
  'ip4="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n "s/.* src \\([0-9.]*\\).*/\\1/p" | head -n1 || true)"',
  'cpus="$(nproc 2>/dev/null || echo 0)"',
  'mem_kb="$(awk "/^MemTotal:/ {print \\$2; exit}" /proc/meminfo 2>/dev/null || echo 0)"',
  'disk_b="$(df -PB1 / 2>/dev/null | awk "NR==2 {print \\$2}" || echo 0)"',
  'docker_api=""',
  'if command -v docker >/dev/null 2>&1; then docker_inst=1; docker_api="$(docker version --format "{{.Server.APIVersion}}" 2>/dev/null || true)"; else docker_inst=0; fi',
  'if command -v wg >/dev/null 2>&1; then wg_inst=1; else wg_inst=0; fi',
  'ssh_ports="$(ss -ltnpH 2>/dev/null | awk \'/"sshd"/ {n=split($4,a,":"); print a[n]}\' | sort -un | paste -sd, - || true)"',
  'if [ "$(id -u)" -eq 0 ]; then sudo_ok=1; elif command -v sudo >/dev/null 2>&1; then sudo_ok=1; else sudo_ok=0; fi',
  'printf "OS_ID=%s\\nOS_VERSION=%s\\nOS_CODENAME=%s\\nARCH=%s\\nKERNEL=%s\\nHOSTNAME=%s\\nIPV4=%s\\nCPUS=%s\\nMEM_KB=%s\\nDISK_BYTES=%s\\nDOCKER=%s\\nDOCKER_API=%s\\nWG=%s\\nSSH_PORTS=%s\\nSUDO=%s\\n" "$os_id" "$os_ver" "$os_code" "$arch" "$kern" "$hn" "$ip4" "$cpus" "$mem_kb" "$disk_b" "$docker_inst" "$docker_api" "$wg_inst" "$ssh_ports" "$sudo_ok"',
].join("\n");

function parseKeyValueOutput(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const idx = raw.indexOf("=");
    if (idx <= 0) continue;
    const key = raw.slice(0, idx).trim();
    const val = raw.slice(idx + 1).trim();
    map[key] = val;
  }
  return map;
}

function isSupportedWorkerOs(osId: string | null, osVersion: string | null): boolean {
  if (!osId || !osVersion) return false;
  const pair = `${osId.toLowerCase()}:${osVersion}`;
  return (
    pair === "ubuntu:24.04" ||
    pair === "ubuntu:26.04" ||
    pair === "debian:12" ||
    pair === "debian:13"
  );
}

interface InternalProvisioningJob {
  dto: NodeProvisioningJobDto;
  readonly subscribers: Set<(snapshot: NodeProvisioningJobDto) => void>;
  activeSession: SshSessionHandle | null;
  cancelled: boolean;
}

const STEP_MARKER_REGEX = /^\[HP-STEP\s+([a-z_]+)\s+(running|succeeded|warning|failed|skipped)\]\s*(.*)$/;
const WG_STATUS_REGEX = /^\[HP-WG-STATUS\s+(connected|configured_pending_udp|skipped)\]/;

function buildInitialSteps(): NodeProvisioningStepDto[] {
  return NODE_PROVISIONING_STEP_KEYS.map((key) => ({
    key,
    status: "pending" as const,
    message: null,
    startedAt: null,
    finishedAt: null,
  }));
}

@Injectable()
export class NodeProvisioningService implements OnModuleDestroy {
  private readonly jobs = new Map<string, InternalProvisioningJob>();
  private readonly jobOrder: string[] = [];
  private readonly transport: SshTransportAdapter;
  private readonly dnsLookup?: SshDnsLookupFn;
  private readonly tunnelWaitMs: number;
  private readonly tunnelPollMs: number;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(NodesService) private readonly nodesService: NodesService,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
    @Inject(ControlPlaneBootstrapService)
    private readonly bootstrapService: ControlPlaneBootstrapService,
    @Optional()
    @Inject(SSH_TRANSPORT_ADAPTER_TOKEN)
    transportAdapter?: SshTransportAdapter,
    @Optional()
    options?: NodeProvisioningServiceOptions,
    @Optional()
    @Inject(WireguardReconcilerService)
    private readonly wireguardReconciler?: WireguardReconcilerService,
    @Optional()
    @Inject(EdgeRouteReconcilerService)
    private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional()
    @Inject(TlsPublishService)
    private readonly tlsPublish?: TlsPublishService,
    @Optional()
    @Inject(EdgeDnsReconcilerService)
    private readonly edgeDnsReconciler?: EdgeDnsReconcilerService,
  ) {
    this.transport = transportAdapter ?? createRealSsh2TransportAdapter();
    this.dnsLookup = options?.dnsLookup;
    this.tunnelWaitMs = options?.tunnelWaitMs ?? DEFAULT_TUNNEL_WAIT_MS;
    this.tunnelPollMs = options?.tunnelPollMs ?? DEFAULT_TUNNEL_POLL_MS;
  }

  public onModuleDestroy(): void {
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      job.activeSession?.close();
      job.activeSession = null;
      job.subscribers.clear();
    }
  }

  public async runSshPreflight(
    input: NodeSshPreflightRequest,
  ): Promise<NodeSshPreflightResultDto> {
    const resolved = await resolveAndValidateSshTarget(input.ssh.host, this.dnsLookup);
    const session = await this.transport.connect({
      resolvedIp: resolved.resolvedIp,
      port: input.ssh.port,
      username: input.ssh.username,
      authMode: input.ssh.authMode,
      ...(input.ssh.sshPassword ? { sshPassword: input.ssh.sshPassword } : {}),
      ...(input.ssh.sshPrivateKey ? { sshPrivateKey: input.ssh.sshPrivateKey } : {}),
      ...(input.ssh.sshPassphrase ? { sshPassphrase: input.ssh.sshPassphrase } : {}),
      ...(input.expectedHostKeyFingerprintSha256
        ? { expectedHostKeyFingerprintSha256: input.expectedHostKeyFingerprintSha256 }
        : {}),
    });

    try {
      const probe = await session.exec(PREFLIGHT_PROBE_SCRIPT, {
        timeoutMs: PREFLIGHT_EXEC_TIMEOUT_MS,
      });
      const kv = parseKeyValueOutput(probe.stdout);
      const osId = kv["OS_ID"] || null;
      const osVersion = kv["OS_VERSION"] || null;
      const osCodename = kv["OS_CODENAME"] || null;
      const architecture = kv["ARCH"] || null;
      const kernelRelease = kv["KERNEL"] || null;
      const hostname = kv["HOSTNAME"] || null;
      const rawIpv4 = kv["IPV4"] || "";
      const detectedIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawIpv4) ? rawIpv4 : null;
      const cpus = Number.parseInt(kv["CPUS"] ?? "0", 10);
      const totalCpuMilli = Number.isFinite(cpus) && cpus > 0 ? cpus * 1000 : null;
      const memKb = Number.parseInt(kv["MEM_KB"] ?? "0", 10);
      const totalMemoryBytes =
        Number.isFinite(memKb) && memKb > 0 ? String(BigInt(memKb) * 1024n) : null;
      const rawDisk = kv["DISK_BYTES"] ?? "";
      const totalStorageBytes = /^\d+$/.test(rawDisk) && rawDisk !== "0" ? rawDisk : null;
      const dockerInstalled = kv["DOCKER"] === "1";
      const dockerApiVersion = kv["DOCKER_API"] || null;
      const wireguardInstalled = kv["WG"] === "1";
      const sudoAvailable = kv["SUDO"] === "1";
      const detectedSshPorts = Array.from(
        new Set(
          [
            input.ssh.port,
            ...(kv["SSH_PORTS"] ?? "")
              .split(",")
              .map((p) => Number.parseInt(p.trim(), 10))
              .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535),
          ],
        ),
      ).sort((a, b) => a - b);

      const osSupported = isSupportedWorkerOs(osId, osVersion);
      const warnings: string[] = [];
      if (!osSupported) {
        warnings.push(
          `Unsupported OS detected (${osId ?? "unknown"} ${osVersion ?? ""}). Supported: Ubuntu 24.04/26.04 or Debian 12/13.`,
        );
      }
      if (architecture && architecture !== "x86_64") {
        warnings.push(`Unsupported CPU architecture '${architecture}' (linux-x64 / x86_64 required).`);
      }
      if (!sudoAvailable && input.ssh.username !== "root") {
        warnings.push("Target user is not root and sudo was not found.");
      }

      return NodeSshPreflightResultDtoSchema.parse({
        host: input.ssh.host,
        port: input.ssh.port,
        username: input.ssh.username,
        hostKeyAlgorithm: session.hostKeyAlgorithm,
        hostKeyFingerprintSha256: session.hostKeyFingerprintSha256,
        osId,
        osVersion,
        osCodename,
        osSupported,
        architecture,
        kernelRelease,
        hostname,
        detectedIpv4,
        totalCpuMilli,
        totalMemoryBytes,
        totalStorageBytes,
        dockerInstalled,
        dockerApiVersion,
        wireguardInstalled,
        detectedSshPorts,
        sudoAvailable,
        warnings,
      });
    } finally {
      session.close();
    }
  }

  public async startSshProvisioningJob(
    input: StartNodeSshProvisioningRequest,
    createdByUserId: string,
    fallbackOrigin?: string,
  ): Promise<NodeProvisioningJobDto> {
    if (
      input.publicIpv4 !== undefined &&
      input.publicIpv4 !== null &&
      !isPublicRoutableIpv4(input.publicIpv4)
    ) {
      const msg = "publicIpv4 must be a publicly routable IPv4 address.";
      throw new ControlPlaneError("VALIDATION_ERROR", msg, {
        details: [
          {
            field: "publicIpv4",
            reason: "public_ipv4_required",
            message: msg,
          },
        ],
      });
    }
    if (input.networkExposure === "nat-outbound" && input.intendedRoles.includes("edge")) {
      const msg =
        "A host behind NAT (outbound-only) cannot be provisioned with the public Edge role.";
      throw new ControlPlaneError("VALIDATION_ERROR", msg, {
        details: [
          {
            field: "intendedRoles",
            reason: "nat_node_cannot_be_public_edge",
            message: msg,
          },
        ],
      });
    }
    if (
      input.networkExposure === "nat-port-forwarded" &&
      (!input.publicIpv4 || !isPublicRoutableIpv4(input.publicIpv4))
    ) {
      const msg = "A publicly routable IPv4 address is required for port-forwarded NAT mode.";
      throw new ControlPlaneError("VALIDATION_ERROR", msg, {
        details: [
          {
            field: "publicIpv4",
            reason: "public_ipv4_required",
            message: msg,
          },
        ],
      });
    }
    if (input.networkExposure === "public-direct") {
      if (input.publicIpv4 !== undefined && input.publicIpv4 !== null) {
        if (!isPublicRoutableIpv4(input.publicIpv4)) {
          const msg =
            "A publicly routable IPv4 address is required when network exposure is public-direct.";
          throw new ControlPlaneError("VALIDATION_ERROR", msg, {
            details: [
              {
                field: "publicIpv4",
                reason: "public_ipv4_required",
                message: msg,
              },
            ],
          });
        }
      } else if (input.ipv4Address && !isPublicRoutableIpv4(input.ipv4Address)) {
        const msg =
          "A publicly routable IPv4 address is required when network exposure is public-direct.";
        throw new ControlPlaneError("VALIDATION_ERROR", msg, {
          details: [
            {
              field: "publicIpv4",
              reason: "public_ipv4_required",
              message: msg,
            },
          ],
        });
      }
    }

    const resolved = await resolveAndValidateSshTarget(input.ssh.host, this.dnsLookup);

    const [targetCluster] = await this.dbClient.db
      .select({
        id: clusters.id,
        name: clusters.name,
        wireguardListenPort: clusters.wireguardListenPort,
      })
      .from(clusters)
      .where(eq(clusters.id, input.clusterId))
      .limit(1);
    if (!targetCluster) {
      const msg = `Cluster '${input.clusterId}' was not found.`;
      throw new ControlPlaneError("NOT_FOUND", msg, {
        details: [{ field: "clusterId", reason: "cluster_not_found", message: msg }],
      });
    }

    if (input.nodePoolId) {
      const [pool] = await this.dbClient.db
        .select({
          id: nodePools.id,
          name: nodePools.name,
          clusterId: nodePools.clusterId,
        })
        .from(nodePools)
        .where(eq(nodePools.id, input.nodePoolId))
        .limit(1);
      if (!pool) {
        const msg = `Node pool '${input.nodePoolId}' was not found.`;
        throw new ControlPlaneError("NOT_FOUND", msg, {
          details: [{ field: "nodePoolId", reason: "node_pool_not_found", message: msg }],
        });
      }
      if (pool.clusterId !== input.clusterId) {
        const [poolCluster] = await this.dbClient.db
          .select({ name: clusters.name })
          .from(clusters)
          .where(eq(clusters.id, pool.clusterId))
          .limit(1);
        const poolClusterName = poolCluster?.name ?? pool.clusterId;
        const targetClusterName = targetCluster.name || targetCluster.id;
        const msg = `Node pool '${pool.name || pool.id}' belongs to cluster '${poolClusterName}' and cannot be used for provisioning in cluster '${targetClusterName}'.`;
        throw new ControlPlaneError("VALIDATION_ERROR", msg, {
          details: [{ field: "nodePoolId", reason: "cluster_mismatch", message: msg }],
        });
      }
    }
    const createdEnrollment = await this.nodesService.createEnrollment(
      {
        clusterId: input.clusterId,
        faultDomainId: input.faultDomainId,
        label: input.label,
        intendedRoles: input.intendedRoles,
        ttlMinutes: input.ttlMinutes,
      },
      createdByUserId,
    );

    const bootstrapInfo = await this.bootstrapService.getBootstrapInfo(fallbackOrigin);
    const controlPlaneUrl = (input.controlPlaneUrl ?? bootstrapInfo.controlPlaneUrl).replace(
      /\/+$/,
      "",
    );
    const tlsPin =
      input.controlPlaneUrl &&
      controlPlaneUrl !== bootstrapInfo.controlPlaneUrl.replace(/\/+$/, "")
        ? await this.bootstrapService.inspectControlPlaneTlsPin(controlPlaneUrl)
        : {
            tlsPinRequired: bootstrapInfo.tlsPinRequired,
            tlsCaCertPem: bootstrapInfo.tlsCaCertPem,
            tlsCaFingerprintSha256: bootstrapInfo.tlsCaFingerprintSha256,
          };
    const jobId = `nprov_${randomBytes(12).toString("hex")}`;
    const nowIso = new Date().toISOString();

    const dto = NodeProvisioningJobDtoSchema.parse({
      jobId,
      enrollmentId: createdEnrollment.enrollment.id,
      clusterId: input.clusterId,
      faultDomainId: input.faultDomainId,
      label: input.label,
      intendedRoles: [...input.intendedRoles],
      nodePoolId: input.nodePoolId ?? null,
      targetHost: input.ssh.host,
      targetPort: input.ssh.port,
      hostKeyFingerprintSha256: input.confirmedHostKeyFingerprintSha256,
      status: "running",
      currentStep: "preflight",
      steps: buildInitialSteps(),
      logs: [],
      enrolledHostId: null,
      wireguardIp: null,
      wireguardStatus: "unknown",
      tunnelStatus: {
        executorConnected: false,
        hostAgentConnected: false,
        heartbeatReceived: false,
      },
      errorCode: null,
      errorMessage: null,
      startedAt: nowIso,
      finishedAt: null,
    });

    const job: InternalProvisioningJob = {
      dto,
      subscribers: new Set(),
      activeSession: null,
      cancelled: false,
    };

    this.jobs.set(jobId, job);
    this.jobOrder.push(jobId);
    this.pruneOldJobs();

    // Ephemeral credentials stay strictly in this closure and are discarded when execution finishes.
    const ephemeralSsh: NodeSshConnectionInput = { ...input.ssh };
    const ephemeralToken = createdEnrollment.enrollmentToken;

    void this.executeProvisioningJob(job, {
      resolvedIp: resolved.resolvedIp,
      ssh: ephemeralSsh,
      confirmedFingerprint: input.confirmedHostKeyFingerprintSha256,
      enrollmentToken: ephemeralToken,
      controlPlaneUrl,
      releaseVersion: bootstrapInfo.releaseVersion,
      tlsCaCertPem: tlsPin.tlsPinRequired ? tlsPin.tlsCaCertPem : null,
      tlsCaFingerprintSha256: tlsPin.tlsPinRequired
        ? tlsPin.tlsCaFingerprintSha256
        : null,
      roles: input.intendedRoles,
      hostname: input.hostname,
      ipv4Address: input.ipv4Address,
      networkExposure: input.networkExposure,
      publicIpv4: input.publicIpv4 ?? null,
      wireguardListenPort: Number(targetCluster.wireguardListenPort),
      skipFirewall: input.skipFirewall,
      nodePoolId: input.nodePoolId ?? null,
    });

    return this.snapshotOf(job);
  }

  public listJobs(): NodeProvisioningJobDto[] {
    return [...this.jobOrder]
      .reverse()
      .map((id) => this.jobs.get(id))
      .filter((j): j is InternalProvisioningJob => Boolean(j))
      .map((j) => this.snapshotOf(j));
  }

  public getJob(jobId: string): NodeProvisioningJobDto {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new ControlPlaneError("NOT_FOUND", `Provisioning job '${jobId}' was not found.`);
    }
    return this.snapshotOf(job);
  }

  public subscribeJob(
    jobId: string,
    listener: (snapshot: NodeProvisioningJobDto) => void,
  ): () => void {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new ControlPlaneError("NOT_FOUND", `Provisioning job '${jobId}' was not found.`);
    }
    job.subscribers.add(listener);
    return () => {
      job.subscribers.delete(listener);
    };
  }

  public cancelJob(jobId: string): NodeProvisioningJobDto {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new ControlPlaneError("NOT_FOUND", `Provisioning job '${jobId}' was not found.`);
    }
    if (job.dto.status !== "running") {
      return this.snapshotOf(job);
    }
    job.cancelled = true;
    job.activeSession?.close();
    job.activeSession = null;
    this.updateJob(job, {
      status: "cancelled",
      errorCode: "OPERATION_INTERRUPTED",
      errorMessage: "Provisioning was cancelled by the administrator.",
      finishedAt: new Date().toISOString(),
    });
    return this.snapshotOf(job);
  }

  private snapshotOf(job: InternalProvisioningJob): NodeProvisioningJobDto {
    return NodeProvisioningJobDtoSchema.parse({
      ...job.dto,
      intendedRoles: [...job.dto.intendedRoles],
      steps: job.dto.steps.map((s) => ({ ...s })),
      logs: [...job.dto.logs],
      tunnelStatus: { ...job.dto.tunnelStatus },
    });
  }

  private emitUpdate(job: InternalProvisioningJob): void {
    const snap = this.snapshotOf(job);
    for (const fn of job.subscribers) {
      try {
        fn(snap);
      } catch {
        // Ignore individual SSE subscriber errors
      }
    }
  }

  private updateJob(
    job: InternalProvisioningJob,
    patch: Partial<NodeProvisioningJobDto>,
  ): void {
    job.dto = {
      ...job.dto,
      ...patch,
    };
    this.emitUpdate(job);
  }

  private updateStep(
    job: InternalProvisioningJob,
    key: NodeProvisioningStepKey,
    status: NodeProvisioningStepStatus,
    message: string | null,
  ): void {
    const nowIso = new Date().toISOString();
    const steps = job.dto.steps.map((step) => {
      if (step.key !== key) return step;
      return {
        ...step,
        status,
        message: message ?? step.message,
        startedAt: step.startedAt ?? nowIso,
        finishedAt:
          status === "succeeded" ||
          status === "warning" ||
          status === "failed" ||
          status === "skipped"
            ? nowIso
            : step.finishedAt,
      };
    });
    this.updateJob(job, {
      currentStep: key,
      steps,
    });
  }

  private appendLog(
    job: InternalProvisioningJob,
    rawLine: string,
    secrets: readonly string[],
  ): void {
    const clean = sanitizeProvisioningLogLine(rawLine, secrets);
    if (!clean) return;

    const wgMatch = WG_STATUS_REGEX.exec(clean);
    if (wgMatch) {
      const wgStatus = wgMatch[1] as NodeWireguardProvisioningStatus;
      this.updateJob(job, { wireguardStatus: wgStatus });
      return;
    }

    const stepMatch = STEP_MARKER_REGEX.exec(clean);
    if (stepMatch) {
      const rawKey = stepMatch[1] as NodeProvisioningStepKey;
      const rawStatus = stepMatch[2] as NodeProvisioningStepStatus;
      const msg = stepMatch[3]?.trim() || null;
      if (NODE_PROVISIONING_STEP_KEYS.includes(rawKey)) {
        this.updateStep(job, rawKey, rawStatus, msg);
      }
    }

    const nextLogs =
      job.dto.logs.length >= MAX_LOG_LINES
        ? [...job.dto.logs.slice(-(MAX_LOG_LINES - 1)), clean]
        : [...job.dto.logs, clean];
    this.updateJob(job, { logs: nextLogs });
  }

  private pruneOldJobs(): void {
    while (this.jobOrder.length > MAX_RETAINED_JOBS) {
      const oldestIdx = this.jobOrder.findIndex((id) => {
        const j = this.jobs.get(id);
        return j && j.dto.status !== "running";
      });
      if (oldestIdx === -1) break;
      const [removedId] = this.jobOrder.splice(oldestIdx, 1);
      if (removedId) {
        this.jobs.delete(removedId);
      }
    }
  }

  private async executeProvisioningJob(
    job: InternalProvisioningJob,
    ctx: {
      readonly resolvedIp: string;
      readonly ssh: NodeSshConnectionInput;
      readonly confirmedFingerprint: string;
      readonly enrollmentToken: string;
      readonly controlPlaneUrl: string;
      readonly releaseVersion: string;
      readonly tlsCaCertPem: string | null;
      readonly tlsCaFingerprintSha256: string | null;
      readonly roles: readonly string[];
      readonly hostname?: string;
      readonly ipv4Address?: string;
      readonly networkExposure?: NodeNetworkExposure;
      readonly publicIpv4?: string | null;
      readonly wireguardListenPort: number;
      readonly skipFirewall: boolean;
      readonly nodePoolId: string | null;
    },
  ): Promise<void> {
    const secretsToRedact = [
      ctx.enrollmentToken,
      ctx.ssh.sshPassword ?? "",
      ctx.ssh.sudoPassword ?? "",
      ctx.ssh.sshPassphrase ?? "",
    ].filter((s) => s.length > 0);

    let session: SshSessionHandle | null = null;
    let remoteDir: string | null = null;
    try {
      this.updateStep(
        job,
        "preflight",
        "running",
        `Connecting via SSH to ${ctx.ssh.host}:${String(ctx.ssh.port)} (verifying TOFU fingerprint)`,
      );

      session = await this.transport.connect({
        resolvedIp: ctx.resolvedIp,
        port: ctx.ssh.port,
        username: ctx.ssh.username,
        authMode: ctx.ssh.authMode,
        ...(ctx.ssh.sshPassword ? { sshPassword: ctx.ssh.sshPassword } : {}),
        ...(ctx.ssh.sshPrivateKey ? { sshPrivateKey: ctx.ssh.sshPrivateKey } : {}),
        ...(ctx.ssh.sshPassphrase ? { sshPassphrase: ctx.ssh.sshPassphrase } : {}),
        expectedHostKeyFingerprintSha256: ctx.confirmedFingerprint,
      });

      if (job.cancelled) {
        session.close();
        return;
      }
      job.activeSession = session;

      const scriptText = await this.bootstrapService.readBootstrapWorkerScript();
      remoteDir = `/tmp/hp-worker-prov-${randomBytes(8).toString("hex")}`;
      const mkdirRes = await session.exec(
        `mkdir -p -m 0700 ${shellSingleQuote(remoteDir)}`,
        { timeoutMs: 10_000 },
      );
      if (mkdirRes.exitCode !== 0) {
        throw new ControlPlaneError(
          "HOST_JOB_FAILED",
          "Failed to create private temporary directory on target node.",
        );
      }

      const remoteScriptPath = `${remoteDir}/bootstrap-worker.sh`;
      const remoteRunnerPath = `${remoteDir}/runner.sh`;
      const remoteEnvPath = `${remoteDir}/token.env`;
      const remoteCaPath = `${remoteDir}/cp-tls-ca.pem`;

      await session.writeFile(remoteScriptPath, scriptText, 0o700);
      await session.writeFile(
        remoteEnvPath,
        `HP_ENROLLMENT_TOKEN=${shellSingleQuote(ctx.enrollmentToken)}\n`,
        0o600,
      );
      if (ctx.tlsCaCertPem) {
        await session.writeFile(remoteCaPath, ctx.tlsCaCertPem, 0o600);
      }

      const args: string[] = [
        "--control-plane-url",
        shellSingleQuote(ctx.controlPlaneUrl),
        "--roles",
        shellSingleQuote(ctx.roles.join(",")),
        "--ssh-port",
        shellSingleQuote(String(ctx.ssh.port)),
        "--wg-port",
        shellSingleQuote(String(ctx.wireguardListenPort)),
      ];
      if (/^\d+\.\d+\.\d+$/.test(ctx.releaseVersion)) {
        args.push("--version", shellSingleQuote(ctx.releaseVersion));
      }
      if (ctx.hostname) {
        args.push("--hostname", shellSingleQuote(ctx.hostname));
      }
      if (ctx.ipv4Address) {
        args.push("--ipv4", shellSingleQuote(ctx.ipv4Address));
      }
      if (ctx.networkExposure) {
        args.push("--network-exposure", shellSingleQuote(ctx.networkExposure));
      }
      if (ctx.publicIpv4) {
        args.push("--public-ipv4", shellSingleQuote(ctx.publicIpv4));
      }
      if (ctx.skipFirewall) {
        args.push("--skip-firewall");
      }
      if (ctx.tlsCaCertPem) {
        args.push("--ca-cert", shellSingleQuote(remoteCaPath));
        if (ctx.tlsCaFingerprintSha256) {
          args.push("--ca-sha256", shellSingleQuote(ctx.tlsCaFingerprintSha256));
        }
      }

      // Upload a 0700 wrapper script that sources the 0600 token file and unconditionally wipes the temp dir on exit.
      const runnerScript = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `trap 'rm -rf -- ${shellSingleQuote(remoteDir)}' EXIT`,
        "set -a",
        `. ${shellSingleQuote(remoteEnvPath)}`,
        "set +a",
        `rm -f -- ${shellSingleQuote(remoteEnvPath)}`,
        `bash ${shellSingleQuote(remoteScriptPath)} ${args.join(" ")}`,
        "",
      ].join("\n");
      await session.writeFile(remoteRunnerPath, runnerScript, 0o700);

      const isRoot = ctx.ssh.username === "root";
      const sudoPass = ctx.ssh.sudoPassword ?? ctx.ssh.sshPassword ?? "";
      const remoteCmd = isRoot
        ? `bash ${shellSingleQuote(remoteRunnerPath)}`
        : sudoPass.length > 0
          ? `sudo -S -p '' bash ${shellSingleQuote(remoteRunnerPath)}`
          : `sudo -n bash ${shellSingleQuote(remoteRunnerPath)}`;

      const execRes = await session.exec(remoteCmd, {
        ...(isRoot || sudoPass.length === 0 ? {} : { stdinText: `${sudoPass}\n` }),
        timeoutMs: BOOTSTRAP_EXEC_TIMEOUT_MS,
        onStdoutLine: (line) => this.appendLog(job, line, secretsToRedact),
        onStderrLine: (line) => this.appendLog(job, line, secretsToRedact),
      });

      if (job.cancelled) {
        return;
      }

      if (execRes.exitCode !== 0) {
        const failedStep = job.dto.currentStep ?? "preflight";
        this.updateStep(
          job,
          failedStep,
          "failed",
          `Bootstrap exited with status ${String(execRes.exitCode)}.`,
        );
        this.updateJob(job, {
          status: "failed",
          errorCode: "HOST_JOB_FAILED",
          errorMessage: `Worker bootstrap failed on step '${failedStep}' (exit code ${String(execRes.exitCode)}).`,
          finishedAt: new Date().toISOString(),
        });
        return;
      }

      // Step 7 verification: wait for enrollment consumption + outbound tunnels + heartbeat
      this.updateStep(
        job,
        "start_verify",
        "running",
        "Waiting for worker outbound tunnels (docker-executor & host-agent) and first heartbeat",
      );

      const deadline = Date.now() + this.tunnelWaitMs;
      let enrolledHostId: string | null = null;
      let wireguardIp: string | null = null;
      let executorConnected = false;
      let hostAgentConnected = false;
      let heartbeatReceived = false;

      while (!job.cancelled && Date.now() <= deadline) {
        if (!enrolledHostId) {
          const [enr] = await this.dbClient.db
            .select({ consumedHostId: nodeEnrollments.consumedHostId })
            .from(nodeEnrollments)
            .where(eq(nodeEnrollments.id, job.dto.enrollmentId))
            .limit(1);
          if (enr?.consumedHostId) {
            enrolledHostId = enr.consumedHostId;
            const [hostRow] = await this.dbClient.db
              .select({
                wireguardIp: hosts.wireguardIp,
                lastHeartbeatAt: hosts.lastHeartbeatAt,
              })
              .from(hosts)
              .where(eq(hosts.id, enrolledHostId))
              .limit(1);
            wireguardIp = hostRow?.wireguardIp ?? null;
            heartbeatReceived = Boolean(hostRow?.lastHeartbeatAt);
            if (ctx.nodePoolId) {
              await this.dbClient.db
                .update(hosts)
                .set({ nodePoolId: ctx.nodePoolId, updatedAt: new Date() })
                .where(eq(hosts.id, enrolledHostId))
                .catch(() => undefined);
            }
          }
        }

        if (enrolledHostId) {
          executorConnected = this.tunnelHub.isConnected(enrolledHostId, "docker-executor");
          hostAgentConnected = this.tunnelHub.isConnected(enrolledHostId, "host-agent");
          if (!heartbeatReceived) {
            const [hostRow] = await this.dbClient.db
              .select({ lastHeartbeatAt: hosts.lastHeartbeatAt })
              .from(hosts)
              .where(eq(hosts.id, enrolledHostId))
              .limit(1);
            heartbeatReceived = Boolean(hostRow?.lastHeartbeatAt);
          }
          this.updateJob(job, {
            enrolledHostId,
            wireguardIp,
            tunnelStatus: {
              executorConnected,
              hostAgentConnected,
              heartbeatReceived,
            },
          });
          if (executorConnected && hostAgentConnected) {
            break;
          }
        }

        await new Promise((r) => setTimeout(r, this.tunnelPollMs));
      }

      if (job.cancelled) {
        return;
      }

      const verifyStatus: NodeProvisioningStepStatus =
        enrolledHostId && executorConnected && hostAgentConnected
          ? "succeeded"
          : enrolledHostId
            ? "warning"
            : "failed";

      const verifyMessage =
        verifyStatus === "succeeded"
          ? "Worker node online: docker-executor and host-agent outbound tunnels connected."
          : verifyStatus === "warning"
            ? "Worker enrolled; waiting for both outbound daemon tunnels to finish connecting."
            : "Bootstrap finished but enrollment record was not consumed by the Control Plane.";

      if (verifyStatus === "succeeded" && enrolledHostId) {
        const postConnectSync = (async () => {
          const [enrolledHost] = await this.dbClient.db
            .select({
              clusterId: hosts.clusterId,
              nodeRoles: hosts.nodeRoles,
              networkExposure: hosts.networkExposure,
            })
            .from(hosts)
            .where(eq(hosts.id, enrolledHostId))
            .limit(1);
          const effectiveClusterId = enrolledHost?.clusterId ?? job.dto.clusterId;
          await this.wireguardReconciler
            ?.reconcileCluster(effectiveClusterId)
            .catch(() => undefined);
          if (
            enrolledHost &&
            enrolledHost.nodeRoles.includes("edge") &&
            enrolledHost.networkExposure !== "nat-outbound"
          ) {
            await this.tlsPublish?.publishToEdgeFleet(effectiveClusterId).catch(() => undefined);
            await this.edgeRouteReconciler
              ?.reconcileCluster(effectiveClusterId)
              .catch(() => undefined);
            await this.edgeDnsReconciler
              ?.reconcileCluster(effectiveClusterId)
              .catch(() => undefined);
          }
        })();
        // Cap best-effort post-connect sync so a slow peer RPC never stalls an enrolled worker job.
        await awaitBestEffortWithTimeout(postConnectSync, POST_CONNECT_SYNC_TIMEOUT_MS);
      }

      this.updateStep(job, "start_verify", verifyStatus, verifyMessage);
      this.updateJob(job, {
        status: verifyStatus === "failed" ? "failed" : "succeeded",
        enrolledHostId,
        wireguardIp,
        tunnelStatus: {
          executorConnected,
          hostAgentConnected,
          heartbeatReceived,
        },
        ...(verifyStatus === "failed"
          ? {
              errorCode: "NODE_TUNNEL_OFFLINE",
              errorMessage: verifyMessage,
            }
          : {}),
        finishedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (job.cancelled) {
        return;
      }
      const code =
        err instanceof ControlPlaneError ? err.code : "HOST_JOB_FAILED";
      const message =
        err instanceof Error
          ? sanitizeProvisioningLogLine(err.message, secretsToRedact)
          : "SSH provisioning failed unexpectedly.";
      const failedStep = job.dto.currentStep ?? "preflight";
      this.updateStep(job, failedStep, "failed", message);
      this.updateJob(job, {
        status: "failed",
        errorCode: code,
        errorMessage: message,
        finishedAt: new Date().toISOString(),
      });
    } finally {
      if (session) {
        if (remoteDir) {
          await session
            .exec(`rm -rf -- ${shellSingleQuote(remoteDir)}`, { timeoutMs: 5_000 })
            .catch(() => undefined);
        }
        session.close();
      }
      job.activeSession = null;
      // Clear ephemeral secrets array
      secretsToRedact.length = 0;
    }
  }
}
