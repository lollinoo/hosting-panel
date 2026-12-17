import { z } from "zod";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);
const NodeSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
const HostnameSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/);

const OCTET_PATTERN = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_CIDR_PATTERN = new RegExp(`^(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\.(${OCTET_PATTERN})\\/(\\d{1,2})$`);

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
  wireguardCidr: WireguardCidrSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ClusterDto = z.infer<typeof ClusterDtoSchema>;

export const CreateClusterRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: NodeSlugSchema,
  wireguardCidr: WireguardCidrSchema.optional(),
});
export type CreateClusterRequest = z.infer<typeof CreateClusterRequestSchema>;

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

export const UniqueNodeRolesSchema = z
  .array(NodeRoleSchema)
  .min(1)
  .max(NODE_ROLES.length)
  .refine((roles) => new Set(roles).size === roles.length, {
    message: "intendedRoles must not contain duplicate roles",
  });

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
  controlPlaneWireguardPublicKey: WireguardPublicKeySchema.nullable(),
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
