import { z } from "zod";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);
const NodeSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
const HOSTNAME_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const HostnameSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(HOSTNAME_PATTERN);

const OCTET_PATTERN = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_PATTERN = new RegExp(
  `^(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\.(${OCTET_PATTERN})$`,
);
const IPV4_CIDR_PATTERN = new RegExp(`^(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\/(\\d{1,2})$`);
const IPV6_GROUP_PATTERN = /^[0-9a-fA-F]{1,4}$/;
const PRINTABLE_ASCII_PATTERN = /^[\x21-\x7e]+$/;
const ENDPOINT_PORT_PATTERN = /^[1-9]\d{0,4}$/;
const IPV4_LIKE_HOST_PATTERN = /^[0-9.]+$/;

function parseCanonicalIpv4(value: string): readonly [number, number, number, number] | null {
  const match = IPV4_PATTERN.exec(value);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
}

/**
 * Returns true if `ip` is a private (RFC 1918), CGNAT (100.64/10), loopback (127/8),
 * link-local (169.254/16), unspecified (0/8), multicast/reserved (>=224), or malformed IPv4 address.
 */
export function isPrivateOrCgnatIpv4(ip: string): boolean {
  const octets = parseCanonicalIpv4(ip);
  if (!octets) {
    return true;
  }
  const [o1, o2] = octets;
  if (o1 === 0 || o1 === 10 || o1 === 127 || o1 >= 224) {
    return true;
  }
  if (o1 === 100 && o2 >= 64 && o2 <= 127) {
    return true;
  }
  if (o1 === 169 && o2 === 254) {
    return true;
  }
  if (o1 === 172 && o2 >= 16 && o2 <= 31) {
    return true;
  }
  if (o1 === 192 && o2 === 168) {
    return true;
  }
  return false;
}

/**
 * Returns true only for strict canonical IPv4 addresses outside private, CGNAT, loopback,
 * link-local, unspecified, and multicast/reserved ranges.
 */
export function isPublicRoutableIpv4(ip: string): boolean {
  return parseCanonicalIpv4(ip) !== null && !isPrivateOrCgnatIpv4(ip);
}

/**
 * Expands a strict IPv6 literal (including `::` compression and IPv4-mapped/embedded
 * dotted-quad suffixes) into 8 16-bit integer groups, or returns `null` if malformed.
 */
function expandIpv6Groups(
  ip: string,
): readonly [number, number, number, number, number, number, number, number] | null {
  if (ip.length < 2 || ip.length > 45 || !/^[0-9a-fA-F:.]+$/.test(ip)) {
    return null;
  }

  let normalized = ip;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) {
      return null;
    }
    const ipv4Part = normalized.slice(lastColon + 1);
    const octets = parseCanonicalIpv4(ipv4Part);
    if (!octets) {
      return null;
    }
    const [o1, o2, o3, o4] = octets;
    const hi = ((o1 << 8) | o2).toString(16);
    const lo = ((o3 << 8) | o4).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
    if (normalized.includes(".")) {
      return null;
    }
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const groups: number[] = [];
  if (doubleColonParts.length === 1) {
    const parts = normalized.split(":");
    if (parts.length !== 8) {
      return null;
    }
    for (const part of parts) {
      if (!IPV6_GROUP_PATTERN.test(part)) {
        return null;
      }
      groups.push(Number.parseInt(part, 16));
    }
  } else {
    const [leftStr = "", rightStr = ""] = doubleColonParts;
    const leftParts = leftStr === "" ? [] : leftStr.split(":");
    const rightParts = rightStr === "" ? [] : rightStr.split(":");
    const missing = 8 - (leftParts.length + rightParts.length);
    if (missing < 1) {
      return null;
    }
    for (const part of leftParts) {
      if (!IPV6_GROUP_PATTERN.test(part)) {
        return null;
      }
      groups.push(Number.parseInt(part, 16));
    }
    for (let i = 0; i < missing; i += 1) {
      groups.push(0);
    }
    for (const part of rightParts) {
      if (!IPV6_GROUP_PATTERN.test(part)) {
        return null;
      }
      groups.push(Number.parseInt(part, 16));
    }
  }

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (
    g0 === undefined ||
    g1 === undefined ||
    g2 === undefined ||
    g3 === undefined ||
    g4 === undefined ||
    g5 === undefined ||
    g6 === undefined ||
    g7 === undefined
  ) {
    return null;
  }

  return [g0, g1, g2, g3, g4, g5, g6, g7];
}

/**
 * Returns true only for publicly routable IPv6 addresses: global unicast (`2000::/3`) or
 * IPv4-mapped IPv6 (`::ffff:a.b.c.d`) whose embedded IPv4 passes `isPublicRoutableIpv4`.
 * Rejects malformed literals, unspecified (`::`), loopback (`::1` in any form),
 * link-local (`fe80::/10`), unique local (`fc00::/7`, including `fd00:ec2::254`), and multicast (`ff00::/8`).
 */
export function isPublicRoutableIpv6(ip: string): boolean {
  const groups = expandIpv6Groups(ip);
  if (!groups) {
    return false;
  }
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    (g7 === 0 || g7 === 1)
  ) {
    return false;
  }

  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    const embeddedIpv4 = `${(g6 >>> 8) & 0xff}.${g6 & 0xff}.${(g7 >>> 8) & 0xff}.${g7 & 0xff}`;
    return isPublicRoutableIpv4(embeddedIpv4);
  }

  if ((g0 & 0xffc0) === 0xfe80) {
    return false;
  }
  if ((g0 & 0xfe00) === 0xfc00) {
    return false;
  }
  if ((g0 & 0xff00) === 0xff00) {
    return false;
  }

  return (g0 & 0xe000) === 0x2000;
}

export interface ParsedWireguardEndpoint {
  readonly host: string;
  readonly port: number;
}

function parseWireguardEndpointPort(rawPort: string): number | null {
  if (!ENDPOINT_PORT_PATTERN.test(rawPort)) {
    return null;
  }
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Parses a WireGuard endpoint formatted as `<host>:<port>` or `[<ipv6>]:<port>`.
 * Rejects whitespace/control characters, unbracketed multi-colon inputs, invalid ports,
 * malformed IPv4/IPv6 literals, and invalid RFC hostnames.
 */
export function parseWireguardEndpoint(raw: string): ParsedWireguardEndpoint | null {
  if (raw.length < 3 || raw.length > 260 || !PRINTABLE_ASCII_PATTERN.test(raw)) {
    return null;
  }

  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]:");
    if (closeIdx <= 1) {
      return null;
    }
    const host = raw.slice(1, closeIdx);
    const rawPort = raw.slice(closeIdx + 2);
    if (host.includes("[") || host.includes("]") || expandIpv6Groups(host) === null) {
      return null;
    }
    const port = parseWireguardEndpointPort(rawPort);
    return port === null ? null : { host, port };
  }

  const firstColon = raw.indexOf(":");
  if (firstColon <= 0 || firstColon !== raw.lastIndexOf(":")) {
    return null;
  }

  const host = raw.slice(0, firstColon);
  const rawPort = raw.slice(firstColon + 1);
  const port = parseWireguardEndpointPort(rawPort);
  if (port === null) {
    return null;
  }

  if (IPV4_LIKE_HOST_PATTERN.test(host)) {
    return parseCanonicalIpv4(host) !== null ? { host, port } : null;
  }

  if (host.length > 253 || !HOSTNAME_PATTERN.test(host)) {
    return null;
  }

  return { host, port };
}

/**
 * Returns true if `raw` is a syntactically valid WireGuard endpoint whose host is a
 * publicly routable IPv4, publicly routable bracketed IPv6, or non-localhost RFC hostname.
 */
export function isPublicRoutableWireguardEndpoint(raw: string): boolean {
  const parsed = parseWireguardEndpoint(raw);
  if (!parsed) {
    return false;
  }

  const { host } = parsed;
  if (host.includes(":")) {
    return isPublicRoutableIpv6(host);
  }
  if (IPV4_LIKE_HOST_PATTERN.test(host)) {
    return isPublicRoutableIpv4(host);
  }

  const lowerHost = host.toLowerCase();
  if (lowerHost === "localhost" || lowerHost.endsWith(".localhost")) {
    return false;
  }

  return true;
}

export function isValidWireguardIpv4Cidr(value: string): boolean {
  const match = IPV4_CIDR_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const o1 = Number(match[1]);
  const o2 = Number(match[2]);
  const o3 = Number(match[3]);
  const o4 = Number(match[4]);
  const prefix = Number(match[5]);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) {
    return false;
  }
  const ipInt = ((o1 << 24) | (o2 << 16) | (o3 << 8) | o4) >>> 0;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & (~mask >>> 0)) === 0;
}

export const WireguardCidrSchema = z.string().refine(isValidWireguardIpv4Cidr, {
  message: "wireguardCidr must be a valid IPv4 network CIDR with prefix /8 to /30 and zeroed host bits",
});

export const WireguardPortSchema = z.number().int().min(1024).max(65535);
export const WireguardMtuSchema = z.number().int().min(1280).max(1500);
export const WireguardEndpointSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (!isPublicRoutableWireguardEndpoint(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        params: { reason: "wireguard_endpoint_invalid" },
        message: "wireguardEndpoint must be a publicly routable host:port (or [ipv6]:port) with port 1..65535",
      });
    }
  });

export const WireguardPublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/, "wireguardPublicKey must be a 44-character base64 Curve25519 key");

export const Ed25519PublicKeyPemSchema = z
  .string()
  .min(1)
  .max(4096)
  .regex(
    /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/,
    "ipcEd25519PublicKey must be a PEM-encoded SPKI public key",
  );

const Base64PayloadSchema = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "Must be valid base64");

export const NODE_ROLES = ["control-plane", "edge", "worker", "data"] as const;
export const NodeRoleSchema = z.enum(NODE_ROLES);
export type NodeRole = z.infer<typeof NodeRoleSchema>;

export const NODE_TRANSPORT_MODES = ["local-uds", "remote-outbound"] as const;
export const NodeTransportModeSchema = z.enum(NODE_TRANSPORT_MODES);
export type NodeTransportMode = z.infer<typeof NodeTransportModeSchema>;

export const NODE_NETWORK_EXPOSURES = [
  "public-direct",
  "nat-outbound",
  "nat-port-forwarded",
] as const;
export const NodeNetworkExposureSchema = z.enum(NODE_NETWORK_EXPOSURES);
export type NodeNetworkExposure = z.infer<typeof NodeNetworkExposureSchema>;

export const NODE_ENROLLMENT_STATUSES = ["pending", "enrolled", "revoked", "expired"] as const;
export const NodeEnrollmentStatusSchema = z.enum(NODE_ENROLLMENT_STATUSES);
export type NodeEnrollmentStatus = z.infer<typeof NodeEnrollmentStatusSchema>;

export const NODE_TUNNEL_COMPONENTS = ["docker-executor", "host-agent"] as const;
export const NodeTunnelComponentSchema = z.enum(NODE_TUNNEL_COMPONENTS);
export type NodeTunnelComponent = z.infer<typeof NodeTunnelComponentSchema>;

export const ClusterDtoSchema = z.object({
  id: EntityIdSchema,
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(64),
  description: z.string().max(500).nullable().optional(),
  region: z.string().max(120).nullable().optional(),
  wireguardCidr: WireguardCidrSchema,
  wireguardListenPort: WireguardPortSchema.optional(),
  wireguardMtu: WireguardMtuSchema.optional(),
  defaultNodePoolId: EntityIdSchema.nullable().optional(),
  nodeCount: z.number().int().nonnegative().optional(),
  poolCount: z.number().int().nonnegative().optional(),
  faultDomainCount: z.number().int().nonnegative().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ClusterDto = z.infer<typeof ClusterDtoSchema>;

export const CreateClusterRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: NodeSlugSchema,
  description: z.string().trim().max(500).nullable().optional(),
  region: z.string().trim().max(120).nullable().optional(),
  wireguardCidr: WireguardCidrSchema.optional(),
  wireguardListenPort: WireguardPortSchema.optional(),
  wireguardMtu: WireguardMtuSchema.optional(),
});
export type CreateClusterRequest = z.infer<typeof CreateClusterRequestSchema>;

export const UpdateClusterRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    region: z.string().trim().max(120).nullable().optional(),
    wireguardCidr: WireguardCidrSchema.optional(),
    wireguardListenPort: WireguardPortSchema.optional(),
    wireguardMtu: WireguardMtuSchema.optional(),
    defaultNodePoolId: EntityIdSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.region !== undefined ||
      value.wireguardCidr !== undefined ||
      value.wireguardListenPort !== undefined ||
      value.wireguardMtu !== undefined ||
      value.defaultNodePoolId !== undefined,
    {
      message: "At least one field must be provided to update a cluster",
    },
  );
export type UpdateClusterRequest = z.infer<typeof UpdateClusterRequestSchema>;

export const FaultDomainDtoSchema = z.object({
  id: EntityIdSchema,
  clusterId: EntityIdSchema,
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(64),
  providerLabel: z.string().min(1).max(64),
  createdAt: IsoDateTimeSchema,
});
export type FaultDomainDto = z.infer<typeof FaultDomainDtoSchema>;

export const CreateFaultDomainRequestSchema = z.object({
  clusterId: EntityIdSchema,
  name: z.string().trim().min(1).max(120),
  slug: NodeSlugSchema,
  providerLabel: z.string().trim().min(1).max(64),
});
export type CreateFaultDomainRequest = z.infer<typeof CreateFaultDomainRequestSchema>;

export const UpdateFaultDomainRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    providerLabel: z.string().trim().min(1).max(64).optional(),
  })
  .refine((value) => value.name !== undefined || value.providerLabel !== undefined, {
    message: "At least one field must be provided to update a fault domain",
  });
export type UpdateFaultDomainRequest = z.infer<typeof UpdateFaultDomainRequestSchema>;

export const UniqueNodeRolesSchema = z
  .array(NodeRoleSchema)
  .min(1)
  .max(NODE_ROLES.length)
  .refine((roles) => new Set(roles).size === roles.length, {
    message: "intendedRoles must not contain duplicate roles",
  });

export const UpdateHostTopologyRequestSchema = z
  .object({
    clusterId: EntityIdSchema.optional(),
    faultDomainId: EntityIdSchema.optional(),
    nodeRoles: UniqueNodeRolesSchema.optional(),
    networkExposure: NodeNetworkExposureSchema.optional(),
    privateIpv4: z.string().ipv4().nullable().optional(),
    publicIpv4: z.string().ipv4().nullable().optional(),
    wireguardEndpoint: WireguardEndpointSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      value.clusterId !== undefined ||
      value.faultDomainId !== undefined ||
      value.nodeRoles !== undefined ||
      value.networkExposure !== undefined ||
      value.privateIpv4 !== undefined ||
      value.publicIpv4 !== undefined ||
      value.wireguardEndpoint !== undefined,
    {
      message: "At least one topology field must be provided",
    },
  );
export type UpdateHostTopologyRequest = z.infer<typeof UpdateHostTopologyRequestSchema>;

export const DeleteHostRequestSchema = z.object({
  cleanupRemote: z.boolean().optional().default(false),
});
export type DeleteHostRequest = z.infer<typeof DeleteHostRequestSchema>;

export const HOST_REMOTE_CLEANUP_STATUSES = [
  "not_requested",
  "scheduled",
  "skipped_offline",
  "failed",
] as const;
export const HostRemoteCleanupStatusSchema = z.enum(HOST_REMOTE_CLEANUP_STATUSES);
export type HostRemoteCleanupStatus = z.infer<typeof HostRemoteCleanupStatusSchema>;

export const DeleteHostResultDtoSchema = z.object({
  hostId: EntityIdSchema,
  deleted: z.literal(true),
  remoteCleanupAttempted: z.boolean(),
  remoteCleanupStatus: HostRemoteCleanupStatusSchema,
  remoteCleanupMessage: z.string().nullable(),
  wireguardReconciled: z.boolean(),
  manualCleanupCommand: z.string().min(1),
});
export type DeleteHostResultDto = z.infer<typeof DeleteHostResultDtoSchema>;

export const CreateNodeEnrollmentRequestSchema = z.object({
  clusterId: EntityIdSchema,
  faultDomainId: EntityIdSchema,
  label: z.string().trim().min(1).max(120),
  intendedRoles: UniqueNodeRolesSchema,
  ttlMinutes: z.number().int().min(5).max(1440).optional().default(60),
});
export type CreateNodeEnrollmentRequest = z.infer<typeof CreateNodeEnrollmentRequestSchema>;

/**
 * Public DTO for a node enrollment record. Strictly forbids `tokenHash` or raw token exposure.
 */
export const NodeEnrollmentDtoSchema = z
  .object({
    id: EntityIdSchema,
    clusterId: EntityIdSchema,
    faultDomainId: EntityIdSchema,
    label: z.string().min(1).max(120),
    intendedRoles: z.array(NodeRoleSchema).min(1),
    status: NodeEnrollmentStatusSchema,
    expiresAt: IsoDateTimeSchema,
    consumedHostId: EntityIdSchema.nullable(),
    createdAt: IsoDateTimeSchema,
    consumedAt: IsoDateTimeSchema.nullable(),
  })
  .strict();
export type NodeEnrollmentDto = z.infer<typeof NodeEnrollmentDtoSchema>;

export const NodeEnrollmentCreatedDtoSchema = z.object({
  enrollment: NodeEnrollmentDtoSchema,
  enrollmentToken: z.string().min(32),
});
export type NodeEnrollmentCreatedDto = z.infer<typeof NodeEnrollmentCreatedDtoSchema>;

export const CompleteNodeEnrollmentRequestSchema = z.object({
  token: z.string().trim().min(32).max(256),
  hostname: HostnameSchema,
  ipv4Address: z.string().ipv4(),
  ipv6Address: z.string().ipv6().nullable().optional(),
  networkExposure: NodeNetworkExposureSchema.optional(),
  privateIpv4: z.string().ipv4().nullable().optional(),
  publicIpv4: z.string().ipv4().nullable().optional(),
  wireguardEndpoint: WireguardEndpointSchema.nullable().optional(),
  wireguardPublicKey: WireguardPublicKeySchema,
  ipcEd25519PublicKey: Ed25519PublicKeyPemSchema,
  totalCpuMilli: z.number().int().positive(),
  totalMemoryBytes: z.string().regex(/^\d+$/),
  totalStorageBytes: z.string().regex(/^\d+$/),
});
export type CompleteNodeEnrollmentRequest = z.infer<typeof CompleteNodeEnrollmentRequestSchema>;

export const CompleteNodeEnrollmentResponseSchema = z.object({
  nodeId: EntityIdSchema,
  clusterId: EntityIdSchema,
  faultDomainId: EntityIdSchema,
  nodeRoles: z.array(NodeRoleSchema).min(1),
  wireguardIp: z.string().ipv4(),
  wireguardCidr: WireguardCidrSchema,
  wireguardListenPort: WireguardPortSchema.default(51820),
  wireguardMtu: WireguardMtuSchema.default(1420),
  controlPlaneWireguardPublicKey: WireguardPublicKeySchema.nullable(),
  controlPlaneWireguardEndpoint: WireguardEndpointSchema.nullable().optional(),
  controlPlaneEd25519PublicKey: Ed25519PublicKeyPemSchema,
  controlPlaneKeyId: z.string().min(1).max(128),
});
export type CompleteNodeEnrollmentResponse = z.infer<typeof CompleteNodeEnrollmentResponseSchema>;

export const NODE_TUNNEL_RPC_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export const NodeTunnelRpcRequestFrameSchema = z.object({
  type: z.literal("rpc_request"),
  requestId: z.string().min(1).max(128),
  component: NodeTunnelComponentSchema,
  method: z.enum(NODE_TUNNEL_RPC_METHODS),
  pathWithQuery: z.string().min(1).max(4096).regex(/^\/\S*$/),
  headers: z.record(z.string(), z.string()),
  bodyBase64: Base64PayloadSchema,
  timeoutMs: z.number().int().positive(),
});
export type NodeTunnelRpcRequestFrame = z.infer<typeof NodeTunnelRpcRequestFrameSchema>;

export const NodeTunnelRpcResponseFrameSchema = z.object({
  type: z.literal("rpc_response"),
  requestId: z.string().min(1).max(128),
  statusCode: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()),
  bodyBase64: Base64PayloadSchema,
});
export type NodeTunnelRpcResponseFrame = z.infer<typeof NodeTunnelRpcResponseFrameSchema>;

export const NodeTunnelHeartbeatFrameSchema = z.object({
  type: z.enum(["ping", "pong"]),
  ts: z.number().finite().nonnegative(),
});
export type NodeTunnelHeartbeatFrame = z.infer<typeof NodeTunnelHeartbeatFrameSchema>;

export const NodeTunnelFrameSchema = z.discriminatedUnion("type", [
  NodeTunnelRpcRequestFrameSchema,
  NodeTunnelRpcResponseFrameSchema,
  NodeTunnelHeartbeatFrameSchema,
]);
export type NodeTunnelFrame = z.infer<typeof NodeTunnelFrameSchema>;

export const ControlPlaneLeaseDtoSchema = z.object({
  leaseKey: z.string().min(1).max(128),
  holderId: z.string().min(1).max(128),
  fencingToken: z.number().int().positive(),
  acquiredAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
});
export type ControlPlaneLeaseDto = z.infer<typeof ControlPlaneLeaseDtoSchema>;

// ============================================================================
// Dual-Mode Worker Node Provisioning & TLS Pinning Contracts (ADR-0054)
// ============================================================================

export const NODE_PROVISIONING_AUTH_MODES = ["password", "private-key"] as const;
export const NodeProvisioningAuthModeSchema = z.enum(NODE_PROVISIONING_AUTH_MODES);
export type NodeProvisioningAuthMode = z.infer<typeof NodeProvisioningAuthModeSchema>;

export const NODE_PROVISIONING_STEP_KEYS = [
  "preflight",
  "packages_docker",
  "node_release",
  "system_firewall",
  "enroll_tls",
  "wireguard",
  "start_verify",
] as const;
export const NodeProvisioningStepKeySchema = z.enum(NODE_PROVISIONING_STEP_KEYS);
export type NodeProvisioningStepKey = z.infer<typeof NodeProvisioningStepKeySchema>;

export const NODE_PROVISIONING_STEP_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "warning",
  "failed",
  "skipped",
] as const;
export const NodeProvisioningStepStatusSchema = z.enum(NODE_PROVISIONING_STEP_STATUSES);
export type NodeProvisioningStepStatus = z.infer<typeof NodeProvisioningStepStatusSchema>;

export const NODE_PROVISIONING_JOB_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export const NodeProvisioningJobStatusSchema = z.enum(NODE_PROVISIONING_JOB_STATUSES);
export type NodeProvisioningJobStatus = z.infer<typeof NodeProvisioningJobStatusSchema>;

export const NODE_WIREGUARD_PROVISIONING_STATUSES = [
  "connected",
  "configured_pending_udp",
  "skipped",
  "unknown",
] as const;
export const NodeWireguardProvisioningStatusSchema = z.enum(NODE_WIREGUARD_PROVISIONING_STATUSES);
export type NodeWireguardProvisioningStatus = z.infer<typeof NodeWireguardProvisioningStatusSchema>;

export const SshHostKeyFingerprintSchema = z
  .string()
  .trim()
  .regex(
    /^SHA256:[A-Za-z0-9+/=]{32,64}$/,
    "SSH host key fingerprint must be formatted as SHA256:<base64>",
  );

const SshTargetHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9.:_-]+$/, "SSH target host must be a valid hostname or IP address");

const SshUsernameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z_][a-zA-Z0-9._-]{0,63}$/, "SSH username contains invalid characters");

/**
 * Ephemeral SSH connection input (RAM-only on the Control Plane; never stored in DB/DTO/audit/logs).
 */
export const NodeSshConnectionInputSchema = z
  .object({
    host: SshTargetHostSchema,
    port: z.number().int().min(1).max(65535).optional().default(22),
    username: SshUsernameSchema.optional().default("root"),
    authMode: NodeProvisioningAuthModeSchema,
    sshPassword: z.string().min(1).max(1024).optional(),
    sshPrivateKey: z.string().min(32).max(32_768).optional(),
    sshPassphrase: z.string().min(1).max(1024).optional(),
    sudoPassword: z.string().min(1).max(1024).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.authMode === "password" && !value.sshPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sshPassword"],
        message: "sshPassword is required when authMode is password",
      });
    }
    if (value.authMode === "private-key" && !value.sshPrivateKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sshPrivateKey"],
        message: "sshPrivateKey is required when authMode is private-key",
      });
    }
  });
export type NodeSshConnectionInput = z.infer<typeof NodeSshConnectionInputSchema>;

export const NodeSshPreflightRequestSchema = z.object({
  ssh: NodeSshConnectionInputSchema,
  expectedHostKeyFingerprintSha256: SshHostKeyFingerprintSchema.optional(),
});
export type NodeSshPreflightRequest = z.infer<typeof NodeSshPreflightRequestSchema>;

/**
 * Public DTO for SSH pre-flight inspection (strictly zero credentials).
 */
export const NodeSshPreflightResultDtoSchema = z
  .object({
    host: SshTargetHostSchema,
    port: z.number().int().min(1).max(65535),
    username: SshUsernameSchema,
    hostKeyAlgorithm: z.string().min(1).max(64),
    hostKeyFingerprintSha256: SshHostKeyFingerprintSchema,
    osId: z.string().max(64).nullable(),
    osVersion: z.string().max(64).nullable(),
    osCodename: z.string().max(64).nullable(),
    osSupported: z.boolean(),
    architecture: z.string().max(64).nullable(),
    kernelRelease: z.string().max(128).nullable(),
    hostname: z.string().max(253).nullable(),
    detectedIpv4: z.string().ipv4().nullable(),
    totalCpuMilli: z.number().int().positive().nullable(),
    totalMemoryBytes: z.string().regex(/^\d+$/).nullable(),
    totalStorageBytes: z.string().regex(/^\d+$/).nullable(),
    dockerInstalled: z.boolean(),
    dockerApiVersion: z.string().max(32).nullable(),
    wireguardInstalled: z.boolean(),
    detectedSshPorts: z.array(z.number().int().min(1).max(65535)),
    sudoAvailable: z.boolean(),
    warnings: z.array(z.string().max(512)),
  })
  .strict();
export type NodeSshPreflightResultDto = z.infer<typeof NodeSshPreflightResultDtoSchema>;

const SafeControlPlaneUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((raw) => {
    try {
      const parsed = new URL(raw);
      return (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !parsed.username &&
        !parsed.password
      );
    } catch {
      return false;
    }
  }, "controlPlaneUrl must be a valid http(s):// URL without embedded credentials");

export const StartNodeSshProvisioningRequestSchema = z.object({
  clusterId: EntityIdSchema,
  faultDomainId: EntityIdSchema,
  label: z.string().trim().min(1).max(120),
  intendedRoles: UniqueNodeRolesSchema,
  nodePoolId: EntityIdSchema.nullable().optional(),
  ttlMinutes: z.number().int().min(5).max(1440).optional().default(60),
  hostname: HostnameSchema.optional(),
  ipv4Address: z.string().ipv4().optional(),
  networkExposure: NodeNetworkExposureSchema.optional(),
  publicIpv4: z.string().ipv4().nullable().optional(),
  skipFirewall: z.boolean().optional().default(false),
  controlPlaneUrl: SafeControlPlaneUrlSchema.optional(),
  ssh: NodeSshConnectionInputSchema,
  confirmedHostKeyFingerprintSha256: SshHostKeyFingerprintSchema,
});
export type StartNodeSshProvisioningRequest = z.infer<typeof StartNodeSshProvisioningRequestSchema>;

export const NodeProvisioningStepDtoSchema = z
  .object({
    key: NodeProvisioningStepKeySchema,
    status: NodeProvisioningStepStatusSchema,
    message: z.string().max(512).nullable(),
    startedAt: IsoDateTimeSchema.nullable(),
    finishedAt: IsoDateTimeSchema.nullable(),
  })
  .strict();
export type NodeProvisioningStepDto = z.infer<typeof NodeProvisioningStepDtoSchema>;

export const NodeProvisioningTunnelStatusDtoSchema = z
  .object({
    executorConnected: z.boolean(),
    hostAgentConnected: z.boolean(),
    heartbeatReceived: z.boolean(),
  })
  .strict();
export type NodeProvisioningTunnelStatusDto = z.infer<typeof NodeProvisioningTunnelStatusDtoSchema>;

/**
 * Public DTO for an SSH worker provisioning job (strictly zero credentials).
 */
export const NodeProvisioningJobDtoSchema = z
  .object({
    jobId: EntityIdSchema,
    enrollmentId: EntityIdSchema,
    clusterId: EntityIdSchema,
    faultDomainId: EntityIdSchema,
    label: z.string().min(1).max(120),
    intendedRoles: z.array(NodeRoleSchema).min(1),
    nodePoolId: EntityIdSchema.nullable(),
    targetHost: SshTargetHostSchema,
    targetPort: z.number().int().min(1).max(65535),
    hostKeyFingerprintSha256: SshHostKeyFingerprintSchema,
    status: NodeProvisioningJobStatusSchema,
    currentStep: NodeProvisioningStepKeySchema.nullable(),
    steps: z.array(NodeProvisioningStepDtoSchema),
    logs: z.array(z.string().max(1024)),
    enrolledHostId: EntityIdSchema.nullable(),
    wireguardIp: z.string().ipv4().nullable(),
    wireguardStatus: NodeWireguardProvisioningStatusSchema,
    tunnelStatus: NodeProvisioningTunnelStatusDtoSchema,
    errorCode: z.string().max(128).nullable(),
    errorMessage: z.string().max(512).nullable(),
    startedAt: IsoDateTimeSchema,
    finishedAt: IsoDateTimeSchema.nullable(),
  })
  .strict();
export type NodeProvisioningJobDto = z.infer<typeof NodeProvisioningJobDtoSchema>;

export const ControlPlaneBootstrapInfoDtoSchema = z
  .object({
    controlPlaneUrl: SafeControlPlaneUrlSchema,
    releaseVersion: z.string().min(1).max(64),
    tlsPinRequired: z.boolean(),
    tlsCaFingerprintSha256: z
      .string()
      .regex(/^[A-Fa-f0-9]{64}$/)
      .nullable(),
    tlsCaCertPem: z
      .string()
      .regex(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/)
      .max(32_768)
      .nullable(),
    bootstrapScriptPath: z.literal("/v1/nodes/bootstrap-script"),
    wireguardUdpPort: z.number().int().min(1).max(65535),
    wireguardMtu: WireguardMtuSchema.optional(),
  })
  .strict();
export type ControlPlaneBootstrapInfoDto = z.infer<typeof ControlPlaneBootstrapInfoDtoSchema>;
