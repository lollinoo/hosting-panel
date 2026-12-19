import { isIPv4, isIPv6 } from "node:net";
import { runAllowlistedBinary, type ExecFileRunner } from "./linux-adapter.js";
import { HostPolicyDeniedError } from "./nftables-baseline.js";

const WG_IFACE_PATTERN = /^[a-zA-Z0-9_-]{1,15}$/;
const WG_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const WG_KEY_PLACEHOLDER_PATTERN = /^[A-Za-z0-9_@./-]{1,256}$/;
const HOSTNAME_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const PORT_DIGITS_PATTERN = /^[1-9]\d{0,4}$/;
const PREFIX_DIGITS_PATTERN = /^(?:0|[1-9]\d{0,2})$/;
const INI_FORBIDDEN_PATTERN = /[\r\n\0=[\];#\s]/;

export const DEFAULT_WIREGUARD_INTERFACE_NAME = "hp-wg0" as const;
export const WIREGUARD_SYNCCONF_PATH = "/run/hosting-panel/hp-wg0.syncconf" as const;

export type WireguardConfigMode = "wg-quick" | "syncconf";

export interface WireguardPeerConfigInput {
  readonly publicKey: string;
  readonly endpoint?: string | null;
  readonly allowedIps: readonly string[] | string;
  readonly persistentKeepalive?: number | null;
}

export interface BuildWireguardInterfaceConfigInput {
  readonly interfaceName: string;
  readonly addressCidr: string;
  readonly privateKey?: string;
  readonly privateKeyPathPlaceholder?: string;
  readonly listenPort?: number;
  readonly mtu?: number;
  readonly mode?: WireguardConfigMode;
  readonly peers: readonly WireguardPeerConfigInput[];
}

export interface WireguardPeerStatus {
  readonly publicKey: string;
  readonly endpoint: string | null;
  readonly allowedIps: readonly string[];
  readonly latestHandshakeEpoch: number;
  readonly rxBytes: number;
  readonly txBytes: number;
}

export interface WireguardProbeResult {
  readonly available: boolean;
  readonly peers: readonly WireguardPeerStatus[];
}

export function assertSafeWireguardInterfaceName(interfaceName: string): string {
  if (typeof interfaceName !== "string" || !WG_IFACE_PATTERN.test(interfaceName)) {
    throw new HostPolicyDeniedError(
      "WireGuard interface name must match /^[a-zA-Z0-9_-]{1,15}$/",
    );
  }
  return interfaceName;
}

function assertValidWireguardKey(key: string, label: string): string {
  if (typeof key !== "string" || !WG_KEY_PATTERN.test(key)) {
    throw new HostPolicyDeniedError(
      `Invalid WireGuard ${label}: expected 44-character base64 Curve25519 key`,
    );
  }
  return key;
}

function assertValidPrivateKeyPlaceholder(value: string): string {
  if (
    typeof value !== "string" ||
    !WG_KEY_PLACEHOLDER_PATTERN.test(value) ||
    value.includes("..")
  ) {
    throw new HostPolicyDeniedError("Invalid WireGuard privateKeyPathPlaceholder");
  }
  return value;
}

function assertValidCidr(rawCidr: string, allowZeroPrefix: boolean, label: string): string {
  if (typeof rawCidr !== "string" || INI_FORBIDDEN_PATTERN.test(rawCidr)) {
    throw new HostPolicyDeniedError(`Invalid WireGuard ${label} CIDR`);
  }
  const slashIdx = rawCidr.indexOf("/");
  if (slashIdx <= 0 || slashIdx !== rawCidr.lastIndexOf("/")) {
    throw new HostPolicyDeniedError(`Invalid WireGuard ${label} CIDR`);
  }
  const addr = rawCidr.slice(0, slashIdx);
  const prefixRaw = rawCidr.slice(slashIdx + 1);
  if (!PREFIX_DIGITS_PATTERN.test(prefixRaw)) {
    throw new HostPolicyDeniedError(`Invalid WireGuard ${label} CIDR prefix`);
  }
  const prefix = Number(prefixRaw);
  const minPrefix = allowZeroPrefix ? 0 : 1;

  if (isIPv4(addr)) {
    if (!Number.isInteger(prefix) || prefix < minPrefix || prefix > 32) {
      throw new HostPolicyDeniedError(`Invalid WireGuard ${label} IPv4 prefix`);
    }
    return `${addr}/${prefix}`;
  }
  if (isIPv6(addr)) {
    if (!Number.isInteger(prefix) || prefix < minPrefix || prefix > 128) {
      throw new HostPolicyDeniedError(`Invalid WireGuard ${label} IPv6 prefix`);
    }
    return `${addr}/${prefix}`;
  }

  throw new HostPolicyDeniedError(`Invalid WireGuard ${label} IP address`);
}

function assertValidEndpoint(endpoint: string): string {
  if (typeof endpoint !== "string" || /[\r\n\0=;#\s\\'"]/.test(endpoint)) {
    throw new HostPolicyDeniedError("Invalid WireGuard peer endpoint");
  }

  const ipv6Match = endpoint.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (ipv6Match) {
    const addr = ipv6Match[1] ?? "";
    const portRaw = ipv6Match[2] ?? "";
    if (!isIPv6(addr) || !PORT_DIGITS_PATTERN.test(portRaw)) {
      throw new HostPolicyDeniedError("Invalid WireGuard IPv6 peer endpoint");
    }
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HostPolicyDeniedError("Invalid WireGuard peer endpoint port");
    }
    return `[${addr}]:${port}`;
  }

  if (endpoint.includes("[") || endpoint.includes("]")) {
    throw new HostPolicyDeniedError("Invalid brackets in WireGuard peer endpoint");
  }

  const colonIdx = endpoint.indexOf(":");
  if (colonIdx <= 0 || colonIdx !== endpoint.lastIndexOf(":")) {
    throw new HostPolicyDeniedError("WireGuard peer endpoint must be host:port");
  }

  const host = endpoint.slice(0, colonIdx);
  const portRaw = endpoint.slice(colonIdx + 1);
  if (!PORT_DIGITS_PATTERN.test(portRaw)) {
    throw new HostPolicyDeniedError("Invalid WireGuard peer endpoint port");
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HostPolicyDeniedError("Invalid WireGuard peer endpoint port");
  }

  if (!isIPv4(host) && (!HOSTNAME_PATTERN.test(host) || host.length > 253)) {
    throw new HostPolicyDeniedError("Invalid WireGuard peer endpoint host");
  }

  return `${host}:${port}`;
}

function normalizeAllowedIps(allowedIps: readonly string[] | string): string[] {
  const rawList =
    typeof allowedIps === "string"
      ? (() => {
          if (/[\r\n\0=[\];#]/.test(allowedIps)) {
            throw new HostPolicyDeniedError("Invalid characters in WireGuard peer allowedIps");
          }
          return allowedIps.split(",").map((entry) => entry.trim());
        })()
      : allowedIps.map((entry) => {
          if (typeof entry !== "string") {
            throw new HostPolicyDeniedError("WireGuard allowedIps entries must be strings");
          }
          return entry;
        });

  if (rawList.length === 0) {
    throw new HostPolicyDeniedError("WireGuard peer allowedIps must contain at least one CIDR");
  }

  return rawList.map((cidr) => assertValidCidr(cidr, true, "allowedIps"));
}

export function buildWireguardInterfaceConfig(
  input: BuildWireguardInterfaceConfigInput,
): string {
  const safeInterfaceName = assertSafeWireguardInterfaceName(input.interfaceName);
  const safeAddressCidr = assertValidCidr(input.addressCidr, false, "interface address");

  const mode = input.mode ?? "wg-quick";
  if (mode !== "wg-quick" && mode !== "syncconf") {
    throw new HostPolicyDeniedError("WireGuard config mode must be 'wg-quick' or 'syncconf'");
  }

  if (input.mtu !== undefined) {
    if (!Number.isInteger(input.mtu) || input.mtu < 1280 || input.mtu > 1500) {
      throw new HostPolicyDeniedError("WireGuard mtu must be an integer between 1280 and 1500");
    }
  }

  let privateKeyLineValue: string;
  if (input.privateKey !== undefined) {
    privateKeyLineValue = assertValidWireguardKey(input.privateKey, "privateKey");
  } else if (input.privateKeyPathPlaceholder !== undefined) {
    privateKeyLineValue = assertValidPrivateKeyPlaceholder(input.privateKeyPathPlaceholder);
  } else {
    throw new HostPolicyDeniedError(
      "WireGuard interface config requires privateKey or privateKeyPathPlaceholder",
    );
  }

  const lines: string[] = [
    `# Hosting Panel WireGuard mesh interface: ${safeInterfaceName}`,
    "[Interface]",
  ];

  if (mode === "wg-quick") {
    lines.push(`Address = ${safeAddressCidr}`);
    if (input.mtu !== undefined) {
      lines.push(`MTU = ${input.mtu}`);
    }
  }

  if (input.listenPort !== undefined) {
    if (
      !Number.isInteger(input.listenPort) ||
      input.listenPort < 1 ||
      input.listenPort > 65535
    ) {
      throw new HostPolicyDeniedError("WireGuard listenPort must be an integer between 1 and 65535");
    }
    lines.push(`ListenPort = ${input.listenPort}`);
  }

  lines.push(`PrivateKey = ${privateKeyLineValue}`);

  for (const peer of input.peers) {
    const publicKey = assertValidWireguardKey(peer.publicKey, "peer publicKey");
    const allowedIps = normalizeAllowedIps(peer.allowedIps);

    lines.push("", "[Peer]", `PublicKey = ${publicKey}`);

    if (peer.endpoint !== undefined && peer.endpoint !== null) {
      lines.push(`Endpoint = ${assertValidEndpoint(peer.endpoint)}`);
    }

    lines.push(`AllowedIPs = ${allowedIps.join(", ")}`);

    if (peer.persistentKeepalive !== undefined && peer.persistentKeepalive !== null) {
      if (
        !Number.isInteger(peer.persistentKeepalive) ||
        peer.persistentKeepalive < 0 ||
        peer.persistentKeepalive > 65535
      ) {
        throw new HostPolicyDeniedError(
          "WireGuard persistentKeepalive must be an integer between 0 and 65535",
        );
      }
      lines.push(`PersistentKeepalive = ${peer.persistentKeepalive}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function parseNonNegativeInt(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    return 0;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function parseWgDump(stdout: string): WireguardPeerStatus[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  const peers: WireguardPeerStatus[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const cols = lines[i]!.split("\t");
    // Interface line in `wg show <iface> dump` has 4 fields; peer lines have 8 fields.
    if (i === 0 && cols.length < 7) {
      continue;
    }
    if (cols.length < 7) {
      continue;
    }

    const publicKey = cols[0] ?? "";
    if (!WG_KEY_PATTERN.test(publicKey)) {
      continue;
    }

    const endpointRaw = cols[2] ?? "";
    const endpoint = endpointRaw === "" || endpointRaw === "(none)" ? null : endpointRaw;

    const allowedIpsRaw = cols[3] ?? "";
    const allowedIps =
      allowedIpsRaw === "" || allowedIpsRaw === "(none)"
        ? []
        : allowedIpsRaw
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);

    peers.push({
      publicKey,
      endpoint,
      allowedIps,
      latestHandshakeEpoch: parseNonNegativeInt(cols[4]),
      rxBytes: parseNonNegativeInt(cols[5]),
      txBytes: parseNonNegativeInt(cols[6]),
    });
  }

  return peers;
}

export async function probeWireguardInterface(
  interfaceName: string,
  runner: ExecFileRunner = runAllowlistedBinary,
): Promise<WireguardProbeResult> {
  const safeIfaceName = assertSafeWireguardInterfaceName(interfaceName);

  try {
    const { stdout } = await runner("/usr/bin/wg", ["show", safeIfaceName, "dump"]);
    if (stdout.trim().length === 0) {
      return { available: false, peers: [] };
    }
    return {
      available: true,
      peers: parseWgDump(stdout),
    };
  } catch (err) {
    if (err instanceof HostPolicyDeniedError) {
      throw err;
    }
    return { available: false, peers: [] };
  }
}
