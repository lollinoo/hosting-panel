import { lookup as dnsLookupDefault } from "node:dns/promises";
import { isIP } from "node:net";
import { ControlPlaneError } from "../common/control-plane.error.js";

export type SshDnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) {
      return null;
    }
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(ip: string): string | null {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return "malformed IPv4 address";
  }
  const [a, b] = octets;
  if (a === 127) {
    return "loopback address (127.0.0.0/8) is forbidden";
  }
  if (a === 0) {
    return "unspecified address (0.0.0.0/8) is forbidden";
  }
  if (a === 169 && b === 254) {
    return "link-local / cloud metadata range (169.254.0.0/16) is forbidden";
  }
  if (a >= 224) {
    return "multicast or reserved IPv4 range (224.0.0.0/4+) is forbidden";
  }
  // Public IPv4, RFC1918 private networks (10/8, 172.16/12, 192.168/16), and CGNAT (100.64/10) are allowed (ADR-0054).
  return null;
}

function expandIpv6(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  const zoneIdx = lower.indexOf("%");
  const clean = zoneIdx === -1 ? lower : lower.slice(0, zoneIdx);

  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  const lastColon = clean.lastIndexOf(":");
  let working = clean;
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(clean.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return null;
  }

  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8) return null;

  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

function isBlockedIpv6(ip: string): string | null {
  const groups = expandIpv6(ip);
  if (!groups) {
    return "malformed IPv6 address";
  }
  const allZero = groups.every((g) => g === 0);
  if (allZero) {
    return "unspecified IPv6 address (::) is forbidden";
  }
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) {
    return "loopback IPv6 address (::1) is forbidden";
  }
  // IPv4-mapped IPv6 ::ffff:a.b.c.d
  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
  }
  // Link-local fe80::/10
  if ((groups[0]! & 0xffc0) === 0xfe80) {
    return "link-local IPv6 range (fe80::/10) is forbidden";
  }
  // Multicast ff00::/8
  if ((groups[0]! & 0xff00) === 0xff00) {
    return "multicast IPv6 range (ff00::/8) is forbidden";
  }
  // AWS/cloud IPv6 metadata endpoint fd00:ec2::254
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  ) {
    return "cloud metadata IPv6 address (fd00:ec2::254) is forbidden";
  }
  return null;
}

export function getBlockedSshTargetReason(ip: string): string | null {
  const family = isIP(ip);
  if (family === 4) {
    return isBlockedIpv4(ip);
  }
  if (family === 6) {
    return isBlockedIpv6(ip);
  }
  return "not a valid IP address";
}

export interface ResolvedSshTarget {
  readonly originalHost: string;
  readonly resolvedIp: string;
  readonly family: 4 | 6;
}

/**
 * Resolves and validates an SSH provisioning target host against ADR-0054 SSRF rules:
 * blocks loopback, link-local, cloud metadata, and multicast; allows public + RFC1918/ULA.
 * Every resolved DNS address is checked, and the validated IP is returned for direct dialing.
 */
export async function resolveAndValidateSshTarget(
  rawHost: string,
  lookupFn?: SshDnsLookupFn,
): Promise<ResolvedSshTarget> {
  const host = rawHost.trim().replace(/^\[|\]$/g, "");
  if (!host || host.length > 253) {
    throw new ControlPlaneError("VALIDATION_ERROR", "SSH target host is invalid.", {
      details: [{ field: "ssh.host", reason: "ssh_target_invalid", message: "Invalid SSH host." }],
    });
  }

  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    const blocked = getBlockedSshTargetReason(host);
    if (blocked) {
      throw new ControlPlaneError(
        "HOST_POLICY_DENIED",
        `SSH target host is forbidden: ${blocked}.`,
        {
          details: [
            {
              field: "ssh.host",
              reason: "ssh_target_forbidden",
              message: `SSH target host is forbidden: ${blocked}.`,
            },
          ],
        },
      );
    }
    return { originalHost: host, resolvedIp: host, family: literalFamily };
  }

  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) {
    throw new ControlPlaneError(
      "HOST_POLICY_DENIED",
      "SSH target host is forbidden: loopback hostname is not allowed.",
      {
        details: [
          {
            field: "ssh.host",
            reason: "ssh_target_forbidden",
            message: "Loopback hostname is not allowed.",
          },
        ],
      },
    );
  }

  let records: ReadonlyArray<{ readonly address: string; readonly family: number }>;
  try {
    records = lookupFn
      ? await lookupFn(host)
      : await dnsLookupDefault(host, { all: true, verbatim: true });
  } catch {
    throw new ControlPlaneError(
      "HOST_JOB_FAILED",
      `Could not resolve SSH target hostname '${host}'.`,
      {
        details: [
          {
            field: "ssh.host",
            reason: "ssh_dns_failed",
            message: "DNS resolution failed for SSH target host.",
          },
        ],
      },
    );
  }

  if (records.length === 0) {
    throw new ControlPlaneError(
      "HOST_JOB_FAILED",
      `No DNS records found for SSH target hostname '${host}'.`,
      {
        details: [
          {
            field: "ssh.host",
            reason: "ssh_dns_failed",
            message: "No DNS records found for SSH target host.",
          },
        ],
      },
    );
  }

  for (const record of records) {
    const blocked = getBlockedSshTargetReason(record.address);
    if (blocked) {
      throw new ControlPlaneError(
        "HOST_POLICY_DENIED",
        `SSH target host resolved to a forbidden address: ${blocked}.`,
        {
          details: [
            {
              field: "ssh.host",
              reason: "ssh_target_forbidden",
              message: `Resolved target IP is forbidden: ${blocked}.`,
            },
          ],
        },
      );
    }
  }

  const chosen = records.find((r) => r.family === 4) ?? records[0]!;
  return {
    originalHost: host,
    resolvedIp: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}
