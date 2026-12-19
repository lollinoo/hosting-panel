import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EDGE_UPSTREAM_PORT_MAX,
  EDGE_UPSTREAM_PORT_MIN,
  isPrivateWireguardIpv4,
} from "@hosting-panel/contracts";

export const DEDICATED_NFTABLES_RULESET_SHA256 =
  "605844f2550aaadf16e1e3e5035ce25f251d44bc04427937981714b97e063134" as const;

export const PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH =
  "/etc/hosting-panel/nftables-dedicated.conf" as const;

/** The boot copy install.sh writes only after it checked that SSH listens on 22 (R202 1.1). */
export const INSTALLED_NFTABLES_RULESET_PATH = "/etc/nftables.d/hosting-panel.nft" as const;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export const REPO_DEDICATED_NFTABLES_RULESET_PATH = resolve(
  MODULE_DIR,
  "../../../infra/linux/nftables-dedicated.conf",
);

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

export class HostPolicyDeniedError extends Error {
  public readonly code = "HOST_POLICY_DENIED" as const;
  public readonly statusCode = 403 as const;

  public constructor(message: string) {
    super(message);
    this.name = "HostPolicyDeniedError";
  }
}

export function resolveDefaultNftablesRulesetPath(): string {
  if (existsSync(PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH)) {
    return PRODUCTION_DEDICATED_NFTABLES_RULESET_PATH;
  }
  return REPO_DEDICATED_NFTABLES_RULESET_PATH;
}

export interface VerifiedStaticRuleset {
  readonly rulesetId: "nftables-dedicated-22-80-443";
  readonly sha256: string;
  readonly byteLength: number;
}

export async function verifyStaticNftablesRuleset(
  rulesetFilePath: string,
  expectedSha256: string = DEDICATED_NFTABLES_RULESET_SHA256,
): Promise<VerifiedStaticRuleset> {
  if (!SHA256_HEX_REGEX.test(expectedSha256)) {
    throw new HostPolicyDeniedError("Pinned nftables ruleset SHA-256 digest is malformed");
  }

  let rulesetBytes: Buffer;
  try {
    rulesetBytes = await readFile(rulesetFilePath);
  } catch {
    throw new HostPolicyDeniedError("Static nftables ruleset file is missing or unreadable");
  }

  const actualSha256 = createHash("sha256").update(rulesetBytes).digest("hex");
  const actualBuf = Buffer.from(actualSha256, "hex");
  const expectedBuf = Buffer.from(expectedSha256.toLowerCase(), "hex");

  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new HostPolicyDeniedError(
      "Static nftables ruleset SHA-256 integrity verification failed",
    );
  }

  return Object.freeze({
    rulesetId: "nftables-dedicated-22-80-443" as const,
    sha256: actualSha256,
    byteLength: rulesetBytes.byteLength,
  });
}

export const WORKER_FIREWALL_TABLE_NAME = "hp_worker_filter" as const;
export const WORKER_FIREWALL_TABLE = `inet ${WORKER_FIREWALL_TABLE_NAME}` as const;
export const EDGE_WG_SET_NAME = "edge_wg_v4" as const;

export type WorkerNetworkExposure = "public-direct" | "nat-outbound" | "nat-port-forwarded";

const ALLOWED_NETWORK_EXPOSURES: ReadonlySet<string> = new Set<WorkerNetworkExposure>([
  "public-direct",
  "nat-outbound",
  "nat-port-forwarded",
]);

export interface WorkerEdgeFirewallSpec {
  readonly sshPorts: readonly number[];
  readonly isEdge: boolean;
  readonly networkExposure: WorkerNetworkExposure;
  readonly wireguardPort: number;
  readonly edgeWireguardIps?: readonly string[];
}

function createValidationError(
  message: string,
): Error & { readonly code: "VALIDATION_ERROR"; readonly statusCode: 400 } {
  return Object.assign(new Error(message), {
    code: "VALIDATION_ERROR" as const,
    statusCode: 400 as const,
  });
}

function assertValidPort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw createValidationError(`${label} must be an integer between 1 and 65535`);
  }
}

export function normalizeEdgeWireguardIps(edgeWireguardIps: readonly string[]): string[] {
  if (!Array.isArray(edgeWireguardIps)) {
    throw createValidationError("edgeWireguardIps must be an array of private IPv4 addresses");
  }
  const unique = new Set<string>();
  for (const ip of edgeWireguardIps) {
    if (!isPrivateWireguardIpv4(ip)) {
      throw createValidationError(
        "Edge WireGuard IP must be a canonical RFC 1918 or RFC 6598 private IPv4 address",
      );
    }
    unique.add(ip);
  }
  return [...unique].sort();
}

/** Renders the deterministic inet hp_worker_filter ruleset matching infra/linux/bootstrap-worker.sh. */
export function renderWorkerEdgeNftablesRuleset(spec: WorkerEdgeFirewallSpec): string {
  if (!Array.isArray(spec.sshPorts) || spec.sshPorts.length === 0) {
    throw createValidationError("sshPorts must be a non-empty array of unique ports (1..65535)");
  }
  const seenSsh = new Set<number>();
  for (const port of spec.sshPorts) {
    assertValidPort(port, "sshPorts entry");
    if (seenSsh.has(port)) {
      throw createValidationError("sshPorts must not contain duplicate ports");
    }
    seenSsh.add(port);
  }
  const sortedSshPorts = [...seenSsh].sort((a, b) => a - b);

  assertValidPort(spec.wireguardPort, "wireguardPort");

  if (!ALLOWED_NETWORK_EXPOSURES.has(spec.networkExposure)) {
    throw createValidationError(
      "networkExposure must be one of: public-direct, nat-outbound, nat-port-forwarded",
    );
  }
  if (spec.isEdge && spec.networkExposure === "nat-outbound") {
    throw createValidationError("NAT-outbound nodes cannot serve as public Edge nodes");
  }

  const normalizedIps =
    spec.edgeWireguardIps !== undefined ? normalizeEdgeWireguardIps(spec.edgeWireguardIps) : [];
  const edgeSetLine =
    normalizedIps.length > 0
      ? `  set ${EDGE_WG_SET_NAME} { type ipv4_addr; elements = { ${normalizedIps.join(", ")} }; }`
      : `  set ${EDGE_WG_SET_NAME} { type ipv4_addr; }`;

  const wgHeader =
    spec.networkExposure !== "nat-outbound"
      ? `permits WireGuard UDP ${spec.wireguardPort}`
      : "outbound-only WireGuard (no inbound UDP)";

  const inputLines = [
    '    iif "lo" accept',
    "    ct state established,related accept",
    "    ct state invalid drop",
    "",
    "    ip protocol icmp accept",
    "    ip6 nexthdr ipv6-icmp accept",
    "    ip6 saddr fe80::/10 ip6 daddr fe80::/10 udp sport 547 udp dport 546 accept",
    "",
    `    iifname "hp-wg0" ip saddr @${EDGE_WG_SET_NAME} tcp dport ${EDGE_UPSTREAM_PORT_MIN}-${EDGE_UPSTREAM_PORT_MAX} ct state new accept`,
    `    tcp dport { ${sortedSshPorts.join(", ")} } ct state new accept`,
  ];
  if (spec.networkExposure !== "nat-outbound") {
    inputLines.push(`    udp dport ${spec.wireguardPort} accept`);
  }
  if (spec.isEdge && spec.networkExposure !== "nat-outbound") {
    // Allow an edge+worker node's ingress container (br-*) to hairpin to its own WireGuard upstreams.
    inputLines.push(
      `    iifname "br-*" tcp dport ${EDGE_UPSTREAM_PORT_MIN}-${EDGE_UPSTREAM_PORT_MAX} ct state new accept`,
    );
    inputLines.push("    tcp dport { 80, 443 } ct state new accept");
  }

  return [
    "#!/usr/sbin/nft -f",
    "# Hosting Panel — Worker Node Role-Aware Firewall Ruleset (ADR-0054)",
    `# Preserves detected SSH ports, ${wgHeader}, restricts WireGuard upstreams`,
    `# to @${EDGE_WG_SET_NAME}, opens 80/443 only on non-NAT-outbound edge nodes, and drops`,
    "# Docker bridge traffic to cloud metadata endpoints without flushing Docker's tables.",
    "",
    `table ${WORKER_FIREWALL_TABLE}`,
    `delete table ${WORKER_FIREWALL_TABLE}`,
    "",
    `table ${WORKER_FIREWALL_TABLE} {`,
    "  # Reconciled atomically by hp-host-agent with cluster Edge WireGuard IPs.",
    edgeSetLine,
    "",
    "  chain input {",
    "    type filter hook input priority filter; policy drop;",
    "",
    ...inputLines,
    "  }",
    "",
    "  chain forward {",
    "    type filter hook forward priority filter; policy accept;",
    "",
    "    ip daddr 169.254.0.0/16 udp dport 53 accept",
    "    ip daddr 169.254.0.0/16 tcp dport 53 accept",
    '    iifname "docker0" ip daddr 169.254.0.0/16 drop',
    '    iifname "br-*" ip daddr 169.254.0.0/16 drop',
    '    iifname "docker0" ip6 daddr fd00:ec2::254 drop',
    '    iifname "br-*" ip6 daddr fd00:ec2::254 drop',
    "",
    // Separate rules avoid wildcard interface names inside anonymous sets (rejected by nftables 1.0.x).
    "    # Docker DNAT forwards published container ports across hp-wg0; restrict new flows to Edge peers.",
    '    iifname "hp-wg0" oifname "docker0" ct state established,related accept',
    '    iifname "hp-wg0" oifname "br-*" ct state established,related accept',
    `    iifname "hp-wg0" oifname "docker0" ip saddr @${EDGE_WG_SET_NAME} ct state new accept`,
    `    iifname "hp-wg0" oifname "br-*" ip saddr @${EDGE_WG_SET_NAME} ct state new accept`,
    '    iifname "hp-wg0" oifname "docker0" drop',
    '    iifname "hp-wg0" oifname "br-*" drop',
    "  }",
    "",
    "  chain output {",
    "    type filter hook output priority filter; policy accept;",
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Builds a single-transaction nftables program that atomically replaces @edge_wg_v4. */
export function buildEdgeWgAllowlistNftProgram(edgeWireguardIps: readonly string[]): string {
  const normalized = normalizeEdgeWireguardIps(edgeWireguardIps);
  const lines = [`flush set ${WORKER_FIREWALL_TABLE} ${EDGE_WG_SET_NAME}`];
  if (normalized.length > 0) {
    lines.push(
      `add element ${WORKER_FIREWALL_TABLE} ${EDGE_WG_SET_NAME} { ${normalized.join(", ")} }`,
    );
  }
  return `${lines.join("\n")}\n`;
}
