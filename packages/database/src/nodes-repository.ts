import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  NODE_NETWORK_EXPOSURES,
  NODE_ROLES,
  isPrivateOrCgnatIpv4,
  isPublicRoutableIpv4,
  isPublicRoutableWireguardEndpoint,
  isValidWireguardIpv4Cidr,
  type ErrorCode,
  type ErrorDetail,
  type NodeEnrollmentStatus,
  type NodeNetworkExposure,
  type NodeRole,
  type NodeTransportMode,
} from "@hosting-panel/contracts";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import {
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStacks,
  authRateLimits,
  clusters,
  controlPlaneLeases,
  dnsFailoverRecords,
  faultDomains,
  hostAllocations,
  hosts,
  managedServices,
  nodeEnrollments,
  nodePools,
  platformInstallations,
  siteReplicas,
  sites,
  workloadReplicas,
} from "./schema.js";

export const DEFAULT_CLUSTER_ID = "cluster_default";
export const DEFAULT_FAULT_DOMAIN_ID = "fd_default";
export const DEFAULT_CLUSTER_WIREGUARD_CIDR = "10.200.0.0/16";
export const DEFAULT_CLUSTER_WIREGUARD_LISTEN_PORT = 51820;
export const DEFAULT_CLUSTER_WIREGUARD_MTU = 1420;
const DEFAULT_NODE_POOL_ID = "pool_default";
const DEFAULT_INSTALLATION_ID = "inst_local_01";

const VALID_NODE_ROLE_SET: ReadonlySet<string> = new Set(NODE_ROLES);
const VALID_NETWORK_EXPOSURE_SET: ReadonlySet<string> = new Set(NODE_NETWORK_EXPOSURES);
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function generatePrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function createRepoError(
  message: string,
  code: ErrorCode,
  details?: readonly ErrorDetail[],
): Error {
  const err = new Error(message) as Error & {
    code: ErrorCode;
    details?: readonly ErrorDetail[];
  };
  err.code = code;
  if (details && details.length > 0) {
    err.details = [...details];
  }
  return err;
}

function extractPgUniqueConstraintText(err: unknown): string | null {
  const top = err as {
    code?: string;
    constraint?: string;
    message?: string;
    cause?: unknown;
  } | null;
  const cause = (top?.cause ?? null) as {
    code?: string;
    constraint?: string;
    message?: string;
  } | null;

  const pgCode = cause?.code ?? top?.code ?? "";
  const combined = [
    top?.constraint ?? "",
    cause?.constraint ?? "",
    top?.message ?? "",
    cause?.message ?? "",
  ].join(" ");

  if (pgCode === "23505" || /duplicate key value violates unique constraint/i.test(combined)) {
    return combined;
  }
  return null;
}

export function hashEnrollmentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function ipv4ToUint32(ip: string): number | null {
  const match = IPV4_PATTERN.exec(ip);
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function uint32ToIpv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

function parseWireguardCidr(cidr: string): { network: number; broadcast: number } {
  if (!isValidWireguardIpv4Cidr(cidr)) {
    throw createRepoError(`Invalid WireGuard CIDR '${cidr}'`, "VALIDATION_ERROR");
  }
  const [ipPart, prefixPart] = cidr.split("/");
  const ipInt = ipv4ToUint32(ipPart!);
  const prefix = Number(prefixPart);
  if (ipInt === null) {
    throw createRepoError(`Invalid WireGuard CIDR '${cidr}'`, "VALIDATION_ERROR");
  }
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return { network, broadcast };
}

function allocateNextWireguardIp(
  cidr: string,
  existingIps: readonly string[],
  options?: { readonly preferControlPlaneAddress?: boolean },
): string {
  const { network, broadcast } = parseWireguardCidr(cidr);
  const used = new Set<number>();
  for (const ip of existingIps) {
    const parsed = ipv4ToUint32(ip);
    if (parsed !== null) {
      used.add(parsed);
    }
  }
  // Reserve network + 1 (.1) for the Control Plane endpoint; remote nodes start at network + 2 (.2).
  const startCandidate = options?.preferControlPlaneAddress ? network + 1 : network + 2;
  for (let candidate = startCandidate; candidate < broadcast; candidate += 1) {
    if (!used.has(candidate)) {
      return uint32ToIpv4(candidate);
    }
  }
  const msg = `No available WireGuard IP addresses remaining in CIDR '${cidr}'`;
  throw createRepoError(msg, "QUOTA_EXCEEDED", [
    { field: "wireguardCidr", reason: "wireguard_cidr_exhausted", message: msg },
  ]);
}

export interface ClusterRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly region: string | null;
  readonly wireguardCidr: string;
  readonly wireguardListenPort: number;
  readonly wireguardMtu: number;
  readonly defaultNodePoolId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ClusterWithCountsRecord extends ClusterRecord {
  readonly nodeCount: number;
  readonly poolCount: number;
  readonly faultDomainCount: number;
}

export interface ClusterWireguardPeerRecord {
  readonly id: string;
  readonly hostname: string;
  readonly transportMode: NodeTransportMode;
  readonly nodeRoles: NodeRole[];
  readonly networkExposure: NodeNetworkExposure;
  readonly ipv4Address: string;
  readonly privateIpv4: string | null;
  readonly publicIpv4: string | null;
  readonly wireguardPublicKey: string | null;
  readonly wireguardIp: string | null;
  readonly wireguardEndpoint: string | null;
}

export interface HostDeletionBlockers {
  readonly hostId: string;
  readonly isControlPlane: boolean;
  readonly siteCount: number;
  readonly appStackCount: number;
  readonly activeAllocationCount: number;
  readonly workloadReplicaCount: number;
  readonly siteReplicaCount: number;
  readonly hasBlockers: boolean;
}

export interface FaultDomainRecord {
  readonly id: string;
  readonly clusterId: string;
  readonly name: string;
  readonly slug: string;
  readonly providerLabel: string;
  readonly createdAt: Date;
}

export interface NodeEnrollmentRecord {
  readonly id: string;
  readonly clusterId: string;
  readonly faultDomainId: string;
  readonly label: string;
  readonly intendedRoles: NodeRole[];
  readonly status: NodeEnrollmentStatus;
  readonly expiresAt: Date;
  readonly consumedHostId: string | null;
  readonly createdByUserId: string | null;
  readonly createdAt: Date;
  readonly consumedAt: Date | null;
}

export interface HostWithTopologyRecord {
  readonly host: typeof hosts.$inferSelect;
  readonly cluster: ClusterRecord | null;
  readonly faultDomain: FaultDomainRecord | null;
}

export interface ControlPlaneLeaseRecord {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly acquiredAt: Date;
  readonly expiresAt: Date;
  readonly updatedAt: Date;
}

function mapCluster(row: typeof clusters.$inferSelect): ClusterRecord {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description ?? null,
    region: row.region ?? null,
    wireguardCidr: row.wireguardCidr,
    wireguardListenPort: Number(row.wireguardListenPort),
    wireguardMtu: Number(row.wireguardMtu),
    defaultNodePoolId: row.defaultNodePoolId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function normalizeOptionalNullableText(
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) {
    const msg = `${field} must be at most ${maxLength} characters.`;
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field, reason: "value_too_long", message: msg },
    ]);
  }
  return trimmed;
}

function assertValidWireguardListenPort(port: number): void {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    const msg = "wireguardListenPort must be an integer between 1024 and 65535.";
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field: "wireguardListenPort", reason: "invalid_wireguard_port", message: msg },
    ]);
  }
}

function assertValidWireguardMtu(mtu: number): void {
  if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 1500) {
    const msg = "wireguardMtu must be an integer between 1280 and 1500.";
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field: "wireguardMtu", reason: "invalid_wireguard_mtu", message: msg },
    ]);
  }
}

function assertValidIpv4Format(value: string, field: string): void {
  if (ipv4ToUint32(value) === null) {
    const msg = `${field} must be a valid IPv4 address.`;
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field, reason: "invalid_ipv4", message: msg },
    ]);
  }
}

function assertValidWireguardEndpoint(value: string): string {
  const trimmed = value.trim();
  if (!isPublicRoutableWireguardEndpoint(trimmed)) {
    const msg =
      "wireguardEndpoint must be a publicly routable host:port (or [ipv6]:port) with port 1..65535.";
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field: "wireguardEndpoint", reason: "wireguard_endpoint_invalid", message: msg },
    ]);
  }
  return trimmed;
}

interface ResolvedNetworkProfile {
  readonly networkExposure: NodeNetworkExposure;
  readonly privateIpv4: string | null;
  readonly publicIpv4: string | null;
  readonly wireguardEndpoint: string | null;
}

interface ResolveHostNetworkProfileInput {
  readonly ipv4Address: string;
  readonly currentExposure?: NodeNetworkExposure;
  readonly currentPrivateIpv4?: string | null;
  readonly currentPublicIpv4?: string | null;
  readonly currentWireguardEndpoint?: string | null;
  readonly requestedExposure?: NodeNetworkExposure;
  readonly requestedPrivateIpv4?: string | null;
  readonly requestedPublicIpv4?: string | null;
  readonly requestedWireguardEndpoint?: string | null;
  readonly roles: readonly NodeRole[];
  readonly rolesField: "intendedRoles" | "nodeRoles";
}

function resolveHostNetworkProfile(
  input: ResolveHostNetworkProfileInput,
): ResolvedNetworkProfile {
  assertValidIpv4Format(input.ipv4Address, "ipv4Address");

  if (input.requestedPrivateIpv4 !== undefined && input.requestedPrivateIpv4 !== null) {
    assertValidIpv4Format(input.requestedPrivateIpv4, "privateIpv4");
  }
  if (input.requestedPublicIpv4 !== undefined && input.requestedPublicIpv4 !== null) {
    assertValidIpv4Format(input.requestedPublicIpv4, "publicIpv4");
    if (!isPublicRoutableIpv4(input.requestedPublicIpv4)) {
      const msg = "publicIpv4 must be a publicly routable IPv4 address.";
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "publicIpv4", reason: "public_ipv4_required", message: msg },
      ]);
    }
  }

  let nextWgEndpoint: string | null;
  if (input.requestedWireguardEndpoint !== undefined) {
    nextWgEndpoint =
      input.requestedWireguardEndpoint === null
        ? null
        : assertValidWireguardEndpoint(input.requestedWireguardEndpoint);
  } else {
    nextWgEndpoint = input.currentWireguardEndpoint ?? null;
  }

  const ipv4IsPrivate = isPrivateOrCgnatIpv4(input.ipv4Address);

  let nextExposure: NodeNetworkExposure;
  if (input.requestedExposure !== undefined) {
    if (!VALID_NETWORK_EXPOSURE_SET.has(input.requestedExposure)) {
      const msg = `Invalid networkExposure '${String(input.requestedExposure)}'.`;
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "networkExposure", reason: "invalid_network_exposure", message: msg },
      ]);
    }
    nextExposure = input.requestedExposure;
  } else if (input.currentExposure !== undefined) {
    nextExposure = input.currentExposure;
  } else if (ipv4IsPrivate) {
    nextExposure =
      input.requestedPublicIpv4 !== undefined && input.requestedPublicIpv4 !== null
        ? "nat-port-forwarded"
        : "nat-outbound";
  } else {
    nextExposure = "public-direct";
  }

  let nextPrivateIpv4 =
    input.requestedPrivateIpv4 !== undefined
      ? input.requestedPrivateIpv4
      : (input.currentPrivateIpv4 ?? null);
  let nextPublicIpv4 =
    input.requestedPublicIpv4 !== undefined
      ? input.requestedPublicIpv4
      : (input.currentPublicIpv4 ?? null);

  if (nextExposure === "nat-outbound") {
    nextPublicIpv4 = null;
    nextWgEndpoint = null;
    if (input.requestedPrivateIpv4 === undefined) {
      if (nextPrivateIpv4 && isPrivateOrCgnatIpv4(nextPrivateIpv4)) {
        // Keep existing private/CGNAT IPv4.
      } else if (ipv4IsPrivate) {
        nextPrivateIpv4 = input.ipv4Address;
      } else {
        // Never copy a public IPv4 into private_ipv4.
        nextPrivateIpv4 = null;
      }
    }
  } else if (nextExposure === "nat-port-forwarded") {
    if (nextPrivateIpv4 === null && ipv4IsPrivate) {
      nextPrivateIpv4 = input.ipv4Address;
    }
    if (
      nextPublicIpv4 === null &&
      input.requestedPublicIpv4 === undefined &&
      isPublicRoutableIpv4(input.ipv4Address)
    ) {
      nextPublicIpv4 = input.ipv4Address;
    }
    if (!nextPublicIpv4 || !isPublicRoutableIpv4(nextPublicIpv4)) {
      const msg =
        "A publicly routable IPv4 address is required when network exposure is nat-port-forwarded.";
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "publicIpv4", reason: "public_ipv4_required", message: msg },
      ]);
    }
  } else {
    // public-direct
    if (
      nextPublicIpv4 === null &&
      input.requestedPublicIpv4 === undefined &&
      isPublicRoutableIpv4(input.ipv4Address)
    ) {
      nextPublicIpv4 = input.ipv4Address;
    }
    if (!nextPublicIpv4 || !isPublicRoutableIpv4(nextPublicIpv4)) {
      const msg =
        "A publicly routable IPv4 address is required when network exposure is public-direct.";
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "publicIpv4", reason: "public_ipv4_required", message: msg },
      ]);
    }
  }

  if (input.roles.includes("edge") && nextExposure === "nat-outbound") {
    const msg =
      "A host behind NAT (outbound-only) cannot hold the public Edge role without port-forwarding and a public IPv4 address.";
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field: input.rolesField, reason: "nat_node_cannot_be_public_edge", message: msg },
    ]);
  }

  return {
    networkExposure: nextExposure,
    privateIpv4: nextPrivateIpv4,
    publicIpv4: nextPublicIpv4,
    wireguardEndpoint: nextWgEndpoint,
  };
}

function mapFaultDomain(row: typeof faultDomains.$inferSelect): FaultDomainRecord {
  return {
    id: row.id,
    clusterId: row.clusterId,
    name: row.name,
    slug: row.slug,
    providerLabel: row.providerLabel,
    createdAt: row.createdAt,
  };
}

const NODE_ENROLLMENT_SAFE_COLUMNS = {
  id: nodeEnrollments.id,
  clusterId: nodeEnrollments.clusterId,
  faultDomainId: nodeEnrollments.faultDomainId,
  label: nodeEnrollments.label,
  intendedRoles: nodeEnrollments.intendedRoles,
  status: nodeEnrollments.status,
  expiresAt: nodeEnrollments.expiresAt,
  consumedHostId: nodeEnrollments.consumedHostId,
  createdByUserId: nodeEnrollments.createdByUserId,
  createdAt: nodeEnrollments.createdAt,
  consumedAt: nodeEnrollments.consumedAt,
};

function mapNodeEnrollment(row: {
  id: string;
  clusterId: string;
  faultDomainId: string;
  label: string;
  intendedRoles: NodeRole[];
  status: NodeEnrollmentStatus;
  expiresAt: Date;
  consumedHostId: string | null;
  createdByUserId: string | null;
  createdAt: Date;
  consumedAt: Date | null;
}): NodeEnrollmentRecord {
  return {
    id: row.id,
    clusterId: row.clusterId,
    faultDomainId: row.faultDomainId,
    label: row.label,
    intendedRoles: [...row.intendedRoles],
    status: row.status,
    expiresAt: row.expiresAt,
    consumedHostId: row.consumedHostId,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
    consumedAt: row.consumedAt,
  };
}

function mapControlPlaneLease(row: typeof controlPlaneLeases.$inferSelect): ControlPlaneLeaseRecord {
  return {
    leaseKey: row.leaseKey,
    holderId: row.holderId,
    fencingToken: Number(row.fencingToken),
    acquiredAt: row.acquiredAt,
    expiresAt: row.expiresAt,
    updatedAt: row.updatedAt,
  };
}

export async function ensureDefaultClusterAndFaultDomain(
  db: DatabaseExecutor,
): Promise<{ readonly cluster: ClusterRecord; readonly faultDomain: FaultDomainRecord }> {
  await db
    .insert(clusters)
    .values({
      id: DEFAULT_CLUSTER_ID,
      name: "Default Cluster",
      slug: "default",
      wireguardCidr: DEFAULT_CLUSTER_WIREGUARD_CIDR,
    })
    .onConflictDoNothing();

  await db
    .insert(faultDomains)
    .values({
      id: DEFAULT_FAULT_DOMAIN_ID,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Local Fault Domain",
      slug: "local",
      providerLabel: "self-hosted",
    })
    .onConflictDoNothing();

  const cluster = await findClusterById(db, DEFAULT_CLUSTER_ID);
  const faultDomain = await findFaultDomainById(db, DEFAULT_FAULT_DOMAIN_ID);
  if (!cluster || !faultDomain) {
    throw createRepoError("Failed to ensure default cluster and fault domain", "INTERNAL_ERROR");
  }
  return { cluster, faultDomain };
}

export async function listClusters(db: DatabaseExecutor): Promise<ClusterRecord[]> {
  const rows = await db
    .select()
    .from(clusters)
    .orderBy(asc(clusters.createdAt), asc(clusters.id));
  return rows.map(mapCluster);
}

export async function listClustersWithCounts(
  db: DatabaseExecutor,
): Promise<ClusterWithCountsRecord[]> {
  const clusterRows = await db
    .select()
    .from(clusters)
    .orderBy(asc(clusters.createdAt), asc(clusters.id));

  if (clusterRows.length === 0) {
    return [];
  }

  const hostCounts = await db
    .select({
      clusterId: hosts.clusterId,
      count: sql<number>`count(*)::int`,
    })
    .from(hosts)
    .where(isNotNull(hosts.clusterId))
    .groupBy(hosts.clusterId);

  const poolCounts = await db
    .select({
      clusterId: nodePools.clusterId,
      count: sql<number>`count(*)::int`,
    })
    .from(nodePools)
    .groupBy(nodePools.clusterId);

  const fdCounts = await db
    .select({
      clusterId: faultDomains.clusterId,
      count: sql<number>`count(*)::int`,
    })
    .from(faultDomains)
    .groupBy(faultDomains.clusterId);

  const nodeCountMap = new Map<string, number>();
  for (const row of hostCounts) {
    if (row.clusterId) {
      nodeCountMap.set(row.clusterId, Number(row.count));
    }
  }
  const poolCountMap = new Map<string, number>();
  for (const row of poolCounts) {
    poolCountMap.set(row.clusterId, Number(row.count));
  }
  const fdCountMap = new Map<string, number>();
  for (const row of fdCounts) {
    fdCountMap.set(row.clusterId, Number(row.count));
  }

  return clusterRows.map((row) => ({
    ...mapCluster(row),
    nodeCount: nodeCountMap.get(row.id) ?? 0,
    poolCount: poolCountMap.get(row.id) ?? 0,
    faultDomainCount: fdCountMap.get(row.id) ?? 0,
  }));
}

export async function findClusterById(
  db: DatabaseExecutor,
  id: string,
): Promise<ClusterRecord | null> {
  const [row] = await db.select().from(clusters).where(eq(clusters.id, id)).limit(1);
  return row ? mapCluster(row) : null;
}

export interface CreateClusterInput {
  readonly id?: string;
  readonly name: string;
  readonly slug: string;
  readonly description?: string | null;
  readonly region?: string | null;
  readonly wireguardCidr?: string;
  readonly wireguardListenPort?: number;
  readonly wireguardMtu?: number;
}

export async function createCluster(
  db: DatabaseExecutor,
  input: CreateClusterInput,
): Promise<ClusterRecord> {
  const name = input.name.trim();
  if (!name) {
    throw createRepoError("Cluster name must not be empty.", "VALIDATION_ERROR", [
      { field: "name", reason: "empty_name", message: "Cluster name must not be empty." },
    ]);
  }
  const slug = input.slug.trim();
  if (!slug) {
    throw createRepoError("Cluster slug must not be empty.", "VALIDATION_ERROR", [
      { field: "slug", reason: "empty_slug", message: "Cluster slug must not be empty." },
    ]);
  }
  const wireguardCidr = input.wireguardCidr ?? DEFAULT_CLUSTER_WIREGUARD_CIDR;
  if (!isValidWireguardIpv4Cidr(wireguardCidr)) {
    const msg = `Invalid WireGuard CIDR '${wireguardCidr}'`;
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field: "wireguardCidr", reason: "invalid_wireguard_cidr", message: msg },
    ]);
  }
  const wireguardListenPort = input.wireguardListenPort ?? DEFAULT_CLUSTER_WIREGUARD_LISTEN_PORT;
  assertValidWireguardListenPort(wireguardListenPort);

  const wireguardMtu = input.wireguardMtu ?? DEFAULT_CLUSTER_WIREGUARD_MTU;
  assertValidWireguardMtu(wireguardMtu);

  const description = normalizeOptionalNullableText(input.description, "description", 500) ?? null;
  const region = normalizeOptionalNullableText(input.region, "region", 120) ?? null;

  const now = new Date();
  const id = input.id ?? generatePrefixedId("cls");
  try {
    const [inserted] = await db
      .insert(clusters)
      .values({
        id,
        name,
        slug,
        description,
        region,
        wireguardCidr,
        wireguardListenPort,
        wireguardMtu,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return mapCluster(inserted!);
  } catch (err) {
    if (extractPgUniqueConstraintText(err) !== null) {
      const msg = `Cluster slug '${slug}' already exists`;
      throw createRepoError(msg, "ALREADY_EXISTS", [
        { field: "slug", reason: "cluster_slug_exists", message: msg },
      ]);
    }
    throw err;
  }
}

export interface UpdateClusterInput {
  readonly name?: string;
  readonly description?: string | null;
  readonly region?: string | null;
  readonly wireguardCidr?: string;
  readonly wireguardListenPort?: number;
  readonly wireguardMtu?: number;
  readonly defaultNodePoolId?: string | null;
}

export async function updateCluster(
  db: DatabaseExecutor,
  clusterId: string,
  input: UpdateClusterInput,
): Promise<ClusterRecord> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(clusters)
      .where(eq(clusters.id, clusterId))
      .for("update");
    if (!existing) {
      const msg = `Cluster '${clusterId}' not found`;
      throw createRepoError(msg, "NOT_FOUND", [
        { field: "clusterId", reason: "cluster_not_found", message: msg },
      ]);
    }

    const patch: Partial<typeof clusters.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) {
        const msg = "Cluster name must not be empty.";
        throw createRepoError(msg, "VALIDATION_ERROR", [
          { field: "name", reason: "empty_name", message: msg },
        ]);
      }
      patch.name = trimmed;
    }

    if (input.description !== undefined) {
      patch.description = normalizeOptionalNullableText(input.description, "description", 500) ?? null;
    }

    if (input.region !== undefined) {
      patch.region = normalizeOptionalNullableText(input.region, "region", 120) ?? null;
    }

    if (input.wireguardListenPort !== undefined) {
      assertValidWireguardListenPort(input.wireguardListenPort);
      patch.wireguardListenPort = input.wireguardListenPort;
    }

    if (input.wireguardMtu !== undefined) {
      assertValidWireguardMtu(input.wireguardMtu);
      patch.wireguardMtu = input.wireguardMtu;
    }

    if (input.wireguardCidr !== undefined) {
      if (!isValidWireguardIpv4Cidr(input.wireguardCidr)) {
        const msg = `Invalid WireGuard CIDR '${input.wireguardCidr}'`;
        throw createRepoError(msg, "VALIDATION_ERROR", [
          { field: "wireguardCidr", reason: "invalid_wireguard_cidr", message: msg },
        ]);
      }
      if (input.wireguardCidr !== existing.wireguardCidr) {
        const [assignedNode] = await tx
          .select({ id: hosts.id })
          .from(hosts)
          .where(and(eq(hosts.clusterId, clusterId), isNotNull(hosts.wireguardIp)))
          .limit(1);
        if (assignedNode) {
          const msg = `Cannot change WireGuard CIDR of cluster '${clusterId}' while nodes have assigned WireGuard IPs.`;
          throw createRepoError(msg, "RESOURCE_LOCKED", [
            { field: "wireguardCidr", reason: "cluster_cidr_locked", message: msg },
          ]);
        }
        patch.wireguardCidr = input.wireguardCidr;
      }
    }

    if (input.defaultNodePoolId !== undefined) {
      if (input.defaultNodePoolId === null) {
        patch.defaultNodePoolId = null;
      } else {
        const [pool] = await tx
          .select({
            id: nodePools.id,
            clusterId: nodePools.clusterId,
            status: nodePools.status,
            isolationPolicy: nodePools.isolationPolicy,
          })
          .from(nodePools)
          .where(eq(nodePools.id, input.defaultNodePoolId))
          .for("share");
        if (!pool) {
          const msg = `Node pool '${input.defaultNodePoolId}' not found.`;
          throw createRepoError(msg, "NOT_FOUND", [
            { field: "defaultNodePoolId", reason: "node_pool_not_found", message: msg },
          ]);
        }
        if (pool.clusterId !== clusterId) {
          const msg = `Node pool '${pool.id}' belongs to cluster '${pool.clusterId}', not '${clusterId}'.`;
          throw createRepoError(msg, "VALIDATION_ERROR", [
            {
              field: "defaultNodePoolId",
              reason: "cluster_default_pool_mismatch",
              message: msg,
            },
          ]);
        }
        if (pool.status !== "active") {
          const msg = `Node pool '${pool.id}' must be active to be set as the cluster default node pool (current status: '${pool.status}').`;
          throw createRepoError(msg, "VALIDATION_ERROR", [
            {
              field: "defaultNodePoolId",
              reason: "pool_not_active",
              message: msg,
            },
          ]);
        }
        if (pool.isolationPolicy !== "dedicated") {
          const msg = `Node pool '${pool.id}' has isolation policy '${pool.isolationPolicy}'; a cluster default node pool must use 'dedicated' isolation so newly enrolled nodes do not bypass shared-readiness gating.`;
          throw createRepoError(msg, "VALIDATION_ERROR", [
            {
              field: "defaultNodePoolId",
              reason: "cluster_default_pool_must_be_dedicated",
              message: msg,
            },
          ]);
        }
        patch.defaultNodePoolId = pool.id;
      }
    }

    const [updated] = await tx
      .update(clusters)
      .set(patch)
      .where(eq(clusters.id, clusterId))
      .returning();

    return mapCluster(updated!);
  });
}

export async function deleteCluster(
  db: DatabaseExecutor,
  clusterId: string,
): Promise<ClusterRecord> {
  if (clusterId === DEFAULT_CLUSTER_ID) {
    const msg = "The default cluster cannot be deleted.";
    throw createRepoError(msg, "RESOURCE_LOCKED", [
      { field: "clusterId", reason: "cluster_default_protected", message: msg },
    ]);
  }

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(clusters)
      .where(eq(clusters.id, clusterId))
      .for("update");
    if (!existing) {
      const msg = `Cluster '${clusterId}' not found`;
      throw createRepoError(msg, "NOT_FOUND", [
        { field: "clusterId", reason: "cluster_not_found", message: msg },
      ]);
    }

    const [hostCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(hosts)
      .where(eq(hosts.clusterId, clusterId));
    const hostCount = Number(hostCountRow?.count ?? 0);
    if (hostCount > 0) {
      const msg = `Cluster still has ${hostCount} registered node(s). Move or remove them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "clusterId", reason: "cluster_has_nodes", message: msg },
      ]);
    }

    const [poolCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(nodePools)
      .where(eq(nodePools.clusterId, clusterId));
    const poolCount = Number(poolCountRow?.count ?? 0);
    if (poolCount > 0) {
      const msg = `Cluster still has ${poolCount} node pool(s). Remove them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "clusterId", reason: "cluster_has_pools", message: msg },
      ]);
    }

    const [managedServiceCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(managedServices)
      .where(eq(managedServices.clusterId, clusterId));
    const managedServiceCount = Number(managedServiceCountRow?.count ?? 0);
    if (managedServiceCount > 0) {
      const msg = `Cluster still has ${managedServiceCount} managed service(s). Remove them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "clusterId", reason: "cluster_has_managed_services", message: msg },
      ]);
    }

    const [dnsFailoverCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(dnsFailoverRecords)
      .where(eq(dnsFailoverRecords.clusterId, clusterId));
    const dnsFailoverCount = Number(dnsFailoverCountRow?.count ?? 0);
    if (dnsFailoverCount > 0) {
      const msg = `Cluster still has ${dnsFailoverCount} DNS failover record(s). Remove them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "clusterId", reason: "cluster_has_dns_failover_records", message: msg },
      ]);
    }

    const [pendingEnrollmentCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(nodeEnrollments)
      .where(
        and(
          eq(nodeEnrollments.clusterId, clusterId),
          eq(nodeEnrollments.status, "pending"),
        ),
      );
    const pendingEnrollmentCount = Number(pendingEnrollmentCountRow?.count ?? 0);
    if (pendingEnrollmentCount > 0) {
      const msg = `Cluster still has ${pendingEnrollmentCount} pending node enrollment(s). Revoke them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "clusterId", reason: "cluster_has_pending_enrollments", message: msg },
      ]);
    }

    // Delete historical non-pending enrollments before fault domains because node_enrollments.fault_domain_id is ON DELETE RESTRICT.
    await tx.delete(nodeEnrollments).where(eq(nodeEnrollments.clusterId, clusterId));
    await tx.delete(faultDomains).where(eq(faultDomains.clusterId, clusterId));

    const [deleted] = await tx
      .delete(clusters)
      .where(eq(clusters.id, clusterId))
      .returning();

    return mapCluster(deleted!);
  });
}

export async function listFaultDomains(
  db: DatabaseExecutor,
  clusterId?: string,
): Promise<FaultDomainRecord[]> {
  const rows = await db
    .select()
    .from(faultDomains)
    .where(clusterId ? eq(faultDomains.clusterId, clusterId) : undefined)
    .orderBy(asc(faultDomains.createdAt), asc(faultDomains.id));
  return rows.map(mapFaultDomain);
}

export async function findFaultDomainById(
  db: DatabaseExecutor,
  id: string,
): Promise<FaultDomainRecord | null> {
  const [row] = await db.select().from(faultDomains).where(eq(faultDomains.id, id)).limit(1);
  return row ? mapFaultDomain(row) : null;
}

export interface CreateFaultDomainInput {
  readonly id?: string;
  readonly clusterId: string;
  readonly name: string;
  readonly slug: string;
  readonly providerLabel?: string;
}

export async function createFaultDomain(
  db: DatabaseExecutor,
  input: CreateFaultDomainInput,
): Promise<FaultDomainRecord> {
  const cluster = await findClusterById(db, input.clusterId);
  if (!cluster) {
    const msg = `Cluster '${input.clusterId}' not found`;
    throw createRepoError(msg, "NOT_FOUND", [
      { field: "clusterId", reason: "cluster_not_found", message: msg },
    ]);
  }
  const id = input.id ?? generatePrefixedId("fd");
  const now = new Date();
  try {
    const [inserted] = await db
      .insert(faultDomains)
      .values({
        id,
        clusterId: input.clusterId,
        name: input.name.trim(),
        slug: input.slug.trim(),
        providerLabel: (input.providerLabel ?? "self-hosted").trim(),
        createdAt: now,
      })
      .returning();
    return mapFaultDomain(inserted!);
  } catch (err) {
    if (extractPgUniqueConstraintText(err) !== null) {
      throw createRepoError(
        `Fault domain slug '${input.slug}' already exists in cluster '${input.clusterId}'`,
        "ALREADY_EXISTS",
      );
    }
    throw err;
  }
}

export interface UpdateFaultDomainInput {
  readonly name?: string;
  readonly providerLabel?: string;
}

export async function updateFaultDomain(
  db: DatabaseExecutor,
  faultDomainId: string,
  input: UpdateFaultDomainInput,
): Promise<FaultDomainRecord> {
  const [existing] = await db
    .select()
    .from(faultDomains)
    .where(eq(faultDomains.id, faultDomainId))
    .limit(1);
  if (!existing) {
    const msg = `Fault domain '${faultDomainId}' not found`;
    throw createRepoError(msg, "NOT_FOUND", [
      { field: "faultDomainId", reason: "fault_domain_not_found", message: msg },
    ]);
  }

  const patch: Partial<typeof faultDomains.$inferInsert> = {};
  if (input.name !== undefined) {
    const trimmed = input.name.trim();
    if (!trimmed) {
      const msg = "Fault domain name must not be empty.";
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "name", reason: "empty_name", message: msg },
      ]);
    }
    patch.name = trimmed;
  }
  if (input.providerLabel !== undefined) {
    const trimmed = input.providerLabel.trim();
    if (!trimmed) {
      const msg = "Fault domain providerLabel must not be empty.";
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "providerLabel", reason: "empty_provider_label", message: msg },
      ]);
    }
    patch.providerLabel = trimmed;
  }

  if (Object.keys(patch).length === 0) {
    return mapFaultDomain(existing);
  }

  const [updated] = await db
    .update(faultDomains)
    .set(patch)
    .where(eq(faultDomains.id, faultDomainId))
    .returning();

  return mapFaultDomain(updated!);
}

export async function deleteFaultDomain(
  db: DatabaseExecutor,
  faultDomainId: string,
): Promise<FaultDomainRecord> {
  if (faultDomainId === DEFAULT_FAULT_DOMAIN_ID) {
    const msg = "The default fault domain cannot be deleted.";
    throw createRepoError(msg, "RESOURCE_LOCKED", [
      { field: "faultDomainId", reason: "fault_domain_default_protected", message: msg },
    ]);
  }

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(faultDomains)
      .where(eq(faultDomains.id, faultDomainId))
      .for("update");
    if (!existing) {
      const msg = `Fault domain '${faultDomainId}' not found`;
      throw createRepoError(msg, "NOT_FOUND", [
        { field: "faultDomainId", reason: "fault_domain_not_found", message: msg },
      ]);
    }

    const [hostCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(hosts)
      .where(eq(hosts.faultDomainId, faultDomainId));
    const hostCount = Number(hostCountRow?.count ?? 0);
    if (hostCount > 0) {
      const msg = `Fault domain still has ${hostCount} registered node(s). Move or remove them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "faultDomainId", reason: "fault_domain_has_nodes", message: msg },
      ]);
    }

    const [pendingCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(nodeEnrollments)
      .where(
        and(
          eq(nodeEnrollments.faultDomainId, faultDomainId),
          eq(nodeEnrollments.status, "pending"),
        ),
      );
    const pendingCount = Number(pendingCountRow?.count ?? 0);
    if (pendingCount > 0) {
      const msg = `Fault domain still has ${pendingCount} pending node enrollment(s). Revoke them first.`;
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "faultDomainId", reason: "fault_domain_has_enrollments", message: msg },
      ]);
    }

    // Remove historical non-pending enrollments referencing this empty fault domain so ON DELETE RESTRICT does not block.
    await tx
      .delete(nodeEnrollments)
      .where(eq(nodeEnrollments.faultDomainId, faultDomainId));

    const [deleted] = await tx
      .delete(faultDomains)
      .where(eq(faultDomains.id, faultDomainId))
      .returning();

    return mapFaultDomain(deleted!);
  });
}

export interface CreateNodeEnrollmentInput {
  readonly id?: string;
  readonly clusterId: string;
  readonly faultDomainId: string;
  readonly label: string;
  readonly intendedRoles: readonly NodeRole[];
  readonly ttlMinutes?: number;
  readonly expiresAt?: Date;
  readonly createdByUserId?: string | null;
  readonly token?: string;
  readonly now?: Date;
}

export async function createNodeEnrollment(
  db: DatabaseExecutor,
  input: CreateNodeEnrollmentInput,
): Promise<{ readonly enrollment: NodeEnrollmentRecord; readonly enrollmentToken: string }> {
  const label = input.label.trim();
  if (!label) {
    throw createRepoError("Enrollment label must not be empty", "VALIDATION_ERROR");
  }
  if (
    input.intendedRoles.length === 0 ||
    new Set(input.intendedRoles).size !== input.intendedRoles.length ||
    input.intendedRoles.some((r) => !VALID_NODE_ROLE_SET.has(r))
  ) {
    throw createRepoError("intendedRoles must be a non-empty list of unique node roles", "VALIDATION_ERROR");
  }

  const now = input.now ?? new Date();
  let expiresAt: Date;
  if (input.expiresAt !== undefined) {
    expiresAt = input.expiresAt;
  } else {
    const ttlMinutes = input.ttlMinutes ?? 60;
    if (!Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 1440) {
      throw createRepoError("ttlMinutes must be an integer between 5 and 1440", "VALIDATION_ERROR");
    }
    expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
  }

  const enrollmentToken = input.token ?? randomBytes(32).toString("base64url");
  if (enrollmentToken.length < 32) {
    throw createRepoError("Enrollment token must be at least 32 characters", "VALIDATION_ERROR");
  }

  const cluster = await findClusterById(db, input.clusterId);
  if (!cluster) {
    const msg = `Cluster '${input.clusterId}' not found`;
    throw createRepoError(msg, "NOT_FOUND", [
      { field: "clusterId", reason: "cluster_not_found", message: msg },
    ]);
  }
  const faultDomain = await findFaultDomainById(db, input.faultDomainId);
  if (!faultDomain) {
    const msg = `Fault domain '${input.faultDomainId}' not found`;
    throw createRepoError(msg, "NOT_FOUND", [
      { field: "faultDomainId", reason: "fault_domain_not_found", message: msg },
    ]);
  }
  if (faultDomain.clusterId !== cluster.id) {
    const msg = `Fault domain '${faultDomain.id}' does not belong to cluster '${cluster.id}'`;
    throw createRepoError(msg, "VALIDATION_ERROR", [
      { field: "faultDomainId", reason: "fault_domain_cluster_mismatch", message: msg },
    ]);
  }

  const tokenHash = hashEnrollmentToken(enrollmentToken);
  const id = input.id ?? generatePrefixedId("enr");

  const [inserted] = await db
    .insert(nodeEnrollments)
    .values({
      id,
      clusterId: cluster.id,
      faultDomainId: faultDomain.id,
      label,
      tokenHash,
      intendedRoles: [...input.intendedRoles],
      status: "pending",
      expiresAt,
      createdByUserId: input.createdByUserId ?? null,
      createdAt: now,
    })
    .returning(NODE_ENROLLMENT_SAFE_COLUMNS);

  return {
    enrollment: mapNodeEnrollment(inserted!),
    enrollmentToken,
  };
}

export async function listNodeEnrollments(
  db: DatabaseExecutor,
  clusterId?: string,
): Promise<NodeEnrollmentRecord[]> {
  const rows = await db
    .select(NODE_ENROLLMENT_SAFE_COLUMNS)
    .from(nodeEnrollments)
    .where(clusterId ? eq(nodeEnrollments.clusterId, clusterId) : undefined)
    .orderBy(desc(nodeEnrollments.createdAt), desc(nodeEnrollments.id));
  return rows.map(mapNodeEnrollment);
}

export async function revokeNodeEnrollment(
  db: DatabaseExecutor,
  id: string,
): Promise<NodeEnrollmentRecord> {
  const [updated] = await db
    .update(nodeEnrollments)
    .set({ status: "revoked" })
    .where(and(eq(nodeEnrollments.id, id), eq(nodeEnrollments.status, "pending")))
    .returning(NODE_ENROLLMENT_SAFE_COLUMNS);

  if (updated) {
    return mapNodeEnrollment(updated);
  }

  const [existing] = await db
    .select(NODE_ENROLLMENT_SAFE_COLUMNS)
    .from(nodeEnrollments)
    .where(eq(nodeEnrollments.id, id))
    .limit(1);

  if (!existing) {
    const msg = `Node enrollment '${id}' not found`;
    throw createRepoError(msg, "NOT_FOUND", [
      { field: "enrollmentId", reason: "enrollment_not_found", message: msg },
    ]);
  }
  if (existing.status === "revoked") {
    return mapNodeEnrollment(existing);
  }
  const msg = `Node enrollment '${id}' cannot be revoked from status '${existing.status}'`;
  throw createRepoError(msg, "VALIDATION_ERROR", [
    { field: "status", reason: "enrollment_not_pending", message: msg },
  ]);
}

export interface ConsumeNodeEnrollmentInput {
  readonly token: string;
  readonly hostname: string;
  readonly ipv4Address: string;
  readonly ipv6Address?: string | null;
  readonly networkExposure?: NodeNetworkExposure;
  readonly privateIpv4?: string | null;
  readonly publicIpv4?: string | null;
  readonly wireguardEndpoint?: string | null;
  readonly wireguardPublicKey: string;
  readonly ipcEd25519PublicKey: string;
  readonly totalCpuMilli: number;
  readonly totalMemoryBytes: string;
  readonly totalStorageBytes: string;
  readonly name?: string;
  readonly platformInstallationId?: string;
  readonly now?: Date;
}

export interface ConsumeNodeEnrollmentResult {
  readonly host: typeof hosts.$inferSelect;
  readonly cluster: ClusterRecord;
  readonly faultDomain: FaultDomainRecord;
  readonly enrollment: NodeEnrollmentRecord;
}

export async function consumeNodeEnrollmentTransactional(
  db: HostingPanelDatabase,
  input: ConsumeNodeEnrollmentInput,
): Promise<ConsumeNodeEnrollmentResult> {
  const rawToken = input.token.trim();
  if (!rawToken) {
    throw createRepoError("Enrollment token is required", "NODE_ENROLLMENT_INVALID");
  }
  const tokenHash = hashEnrollmentToken(rawToken);
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [enrollment] = await tx
      .select()
      .from(nodeEnrollments)
      .where(eq(nodeEnrollments.tokenHash, tokenHash))
      .for("update");

    if (!enrollment) {
      throw createRepoError("Invalid node enrollment token", "NODE_ENROLLMENT_INVALID");
    }
    if (enrollment.status === "expired") {
      throw createRepoError("Node enrollment token has expired", "NODE_ENROLLMENT_EXPIRED");
    }
    if (enrollment.status !== "pending") {
      throw createRepoError("Node enrollment token is no longer valid", "NODE_ENROLLMENT_INVALID");
    }
    if (enrollment.expiresAt.getTime() <= now.getTime()) {
      throw createRepoError("Node enrollment token has expired", "NODE_ENROLLMENT_EXPIRED");
    }

    const networkProfile = resolveHostNetworkProfile({
      ipv4Address: input.ipv4Address,
      requestedExposure: input.networkExposure,
      requestedPrivateIpv4: input.privateIpv4,
      requestedPublicIpv4: input.publicIpv4,
      requestedWireguardEndpoint: input.wireguardEndpoint,
      roles: enrollment.intendedRoles,
      rolesField: "intendedRoles",
    });

    // Lock the cluster row to serialize WireGuard IP allocation across concurrent enrollments.
    const [clusterRow] = await tx
      .select()
      .from(clusters)
      .where(eq(clusters.id, enrollment.clusterId))
      .for("update");
    if (!clusterRow) {
      throw createRepoError(`Cluster '${enrollment.clusterId}' not found`, "NOT_FOUND");
    }

    const [faultDomainRow] = await tx
      .select()
      .from(faultDomains)
      .where(eq(faultDomains.id, enrollment.faultDomainId))
      .limit(1);
    if (!faultDomainRow) {
      throw createRepoError(`Fault domain '${enrollment.faultDomainId}' not found`, "NOT_FOUND");
    }

    const usedIpRows = await tx
      .select({ wireguardIp: hosts.wireguardIp })
      .from(hosts)
      .where(and(eq(hosts.clusterId, clusterRow.id), isNotNull(hosts.wireguardIp)));

    const wireguardIp = allocateNextWireguardIp(
      clusterRow.wireguardCidr,
      usedIpRows
        .map((r) => r.wireguardIp)
        .filter((ip): ip is string => typeof ip === "string" && ip.length > 0),
    );

    let installationId = input.platformInstallationId;
    if (!installationId) {
      const [existingInstallation] = await tx
        .select({ id: platformInstallations.id })
        .from(platformInstallations)
        .orderBy(asc(platformInstallations.createdAt))
        .limit(1);
      if (existingInstallation) {
        installationId = existingInstallation.id;
      } else {
        await tx
          .insert(platformInstallations)
          .values({
            id: DEFAULT_INSTALLATION_ID,
            name: "Hosting Control Panel Local Appliance",
            specVersion: "HCP-SPEC-003",
            phase: "phase-2",
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing();
        installationId = DEFAULT_INSTALLATION_ID;
      }
    }

    let initialNodePoolId: string | null = null;
    if (clusterRow.defaultNodePoolId) {
      const [clusterDefaultPool] = await tx
        .select({
          id: nodePools.id,
          clusterId: nodePools.clusterId,
          status: nodePools.status,
          isolationPolicy: nodePools.isolationPolicy,
        })
        .from(nodePools)
        .where(eq(nodePools.id, clusterRow.defaultNodePoolId))
        .for("share");
      if (
        clusterDefaultPool &&
        clusterDefaultPool.clusterId === clusterRow.id &&
        clusterDefaultPool.status === "active" &&
        clusterDefaultPool.isolationPolicy === "dedicated"
      ) {
        initialNodePoolId = clusterDefaultPool.id;
      }
    } else if (clusterRow.id === DEFAULT_CLUSTER_ID) {
      const [existingDefaultPool] = await tx
        .select({ id: nodePools.id })
        .from(nodePools)
        .where(eq(nodePools.id, DEFAULT_NODE_POOL_ID))
        .limit(1);
      if (!existingDefaultPool) {
        await ensureDefaultClusterAndFaultDomain(tx);
        await tx
          .insert(nodePools)
          .values({
            id: DEFAULT_NODE_POOL_ID,
            clusterId: DEFAULT_CLUSTER_ID,
            name: "Default Dedicated Pool",
            slug: "default",
            isolationPolicy: "dedicated",
            dedicatedOrganizationId: null,
            allowCustomCompose: false,
            status: "active",
          })
          .onConflictDoNothing();
      }
      initialNodePoolId = DEFAULT_NODE_POOL_ID;
    }

    const hostId = generatePrefixedId("hst");
    let createdHost: typeof hosts.$inferSelect | undefined;
    try {
      const [insertedHost] = await tx
        .insert(hosts)
        .values({
          id: hostId,
          platformInstallationId: installationId,
          name: (input.name ?? enrollment.label).trim(),
          hostname: input.hostname.trim(),
          ipv4Address: input.ipv4Address,
          ipv6Address: input.ipv6Address ?? null,
          status: "ready",
          hostingMode: "dedicated",
          totalCpuMilli: input.totalCpuMilli,
          totalMemoryBytes: input.totalMemoryBytes,
          totalStorageBytes: input.totalStorageBytes,
          securityReviewed: false,
          sharedApproved: false,
          metadata: {},
          clusterId: clusterRow.id,
          faultDomainId: faultDomainRow.id,
          nodePoolId: initialNodePoolId,
          nodeRoles: [...enrollment.intendedRoles],
          transportMode: "remote-outbound",
          networkExposure: networkProfile.networkExposure,
          privateIpv4: networkProfile.privateIpv4,
          publicIpv4: networkProfile.publicIpv4,
          wireguardPublicKey: input.wireguardPublicKey,
          wireguardIp,
          wireguardEndpoint: networkProfile.wireguardEndpoint,
          ipcEd25519PublicKey: input.ipcEd25519PublicKey,
          enrollmentStatus: "enrolled",
          fencingEpoch: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      createdHost = insertedHost;
    } catch (err) {
      if (extractPgUniqueConstraintText(err) !== null) {
        throw createRepoError(
          `Host '${input.hostname}' or assigned WireGuard IP already exists`,
          "ALREADY_EXISTS",
        );
      }
      throw err;
    }

    const [updatedEnrollment] = await tx
      .update(nodeEnrollments)
      .set({
        status: "enrolled",
        consumedHostId: createdHost!.id,
        consumedAt: now,
      })
      .where(eq(nodeEnrollments.id, enrollment.id))
      .returning(NODE_ENROLLMENT_SAFE_COLUMNS);

    return {
      host: createdHost!,
      cluster: mapCluster(clusterRow),
      faultDomain: mapFaultDomain(faultDomainRow),
      enrollment: mapNodeEnrollment(updatedEnrollment!),
    };
  });
}

export async function findHostById(
  db: DatabaseExecutor,
  hostId: string,
): Promise<HostWithTopologyRecord | null> {
  const [row] = await db
    .select({
      host: hosts,
      cluster: clusters,
      faultDomain: faultDomains,
    })
    .from(hosts)
    .leftJoin(clusters, eq(hosts.clusterId, clusters.id))
    .leftJoin(faultDomains, eq(hosts.faultDomainId, faultDomains.id))
    .where(eq(hosts.id, hostId))
    .limit(1);

  if (!row) {
    return null;
  }

  return {
    host: row.host,
    cluster: row.cluster ? mapCluster(row.cluster) : null,
    faultDomain: row.faultDomain ? mapFaultDomain(row.faultDomain) : null,
  };
}

export interface UpdateHostTopologyInput {
  readonly clusterId?: string;
  readonly faultDomainId?: string;
  readonly nodeRoles?: readonly NodeRole[];
  readonly networkExposure?: NodeNetworkExposure;
  readonly privateIpv4?: string | null;
  readonly publicIpv4?: string | null;
  readonly wireguardEndpoint?: string | null;
}

export async function updateHostTopology(
  db: DatabaseExecutor,
  hostId: string,
  input: UpdateHostTopologyInput,
): Promise<HostWithTopologyRecord> {
  return db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .for("update");
    if (!host) {
      const msg = `Host '${hostId}' not found`;
      throw createRepoError(msg, "NOT_FOUND", [
        { field: "hostId", reason: "host_not_found", message: msg },
      ]);
    }

    const targetClusterId = input.clusterId !== undefined ? input.clusterId : host.clusterId;
    const targetFaultDomainId =
      input.faultDomainId !== undefined ? input.faultDomainId : host.faultDomainId;

    let targetClusterRow: typeof clusters.$inferSelect | null = null;
    if (targetClusterId !== null) {
      const [clusterRow] = await tx
        .select()
        .from(clusters)
        .where(eq(clusters.id, targetClusterId))
        .for("update");
      if (!clusterRow) {
        const msg = `Cluster '${targetClusterId}' not found`;
        throw createRepoError(msg, "NOT_FOUND", [
          { field: "clusterId", reason: "cluster_not_found", message: msg },
        ]);
      }
      targetClusterRow = clusterRow;
    }

    let targetFaultDomainRow: typeof faultDomains.$inferSelect | null = null;
    if (targetFaultDomainId !== null) {
      const [fdRow] = await tx
        .select()
        .from(faultDomains)
        .where(eq(faultDomains.id, targetFaultDomainId))
        .for("share");
      if (!fdRow) {
        const msg = `Fault domain '${targetFaultDomainId}' not found`;
        throw createRepoError(msg, "NOT_FOUND", [
          { field: "faultDomainId", reason: "fault_domain_not_found", message: msg },
        ]);
      }
      if (targetClusterId === null || fdRow.clusterId !== targetClusterId) {
        const msg = `Fault domain '${fdRow.id}' belongs to cluster '${fdRow.clusterId}', not '${targetClusterId ?? "none"}'.`;
        throw createRepoError(msg, "VALIDATION_ERROR", [
          { field: "faultDomainId", reason: "fault_domain_cluster_mismatch", message: msg },
        ]);
      }
      targetFaultDomainRow = fdRow;
    }

    if (input.nodeRoles !== undefined) {
      if (
        input.nodeRoles.length === 0 ||
        new Set(input.nodeRoles).size !== input.nodeRoles.length ||
        input.nodeRoles.some((r) => !VALID_NODE_ROLE_SET.has(r))
      ) {
        const msg = "nodeRoles must be a non-empty list of unique node roles.";
        throw createRepoError(msg, "VALIDATION_ERROR", [
          { field: "nodeRoles", reason: "invalid_node_roles", message: msg },
        ]);
      }
    }
    const nextRoles: NodeRole[] = input.nodeRoles ? [...input.nodeRoles] : [...host.nodeRoles];

    if (host.transportMode === "local-uds" && !nextRoles.includes("control-plane")) {
      const msg = "The local Control Plane host must retain the 'control-plane' role.";
      throw createRepoError(msg, "VALIDATION_ERROR", [
        { field: "nodeRoles", reason: "control_plane_role_required", message: msg },
      ]);
    }

    const networkProfile = resolveHostNetworkProfile({
      ipv4Address: host.ipv4Address,
      currentExposure: host.networkExposure,
      currentPrivateIpv4: host.privateIpv4,
      currentPublicIpv4: host.publicIpv4,
      currentWireguardEndpoint: host.wireguardEndpoint,
      requestedExposure: input.networkExposure,
      requestedPrivateIpv4: input.privateIpv4,
      requestedPublicIpv4: input.publicIpv4,
      requestedWireguardEndpoint: input.wireguardEndpoint,
      roles: nextRoles,
      rolesField: "nodeRoles",
    });

    const clusterChanged = targetClusterId !== null && targetClusterId !== host.clusterId;
    if (clusterChanged) {
      const blockers = await checkHostDeletionBlockers(tx, hostId);
      if (hasActiveWorkloadBlockers(blockers)) {
        const msg = `Host cannot be moved to another cluster while it still has active resources: ${formatActiveWorkloadParts(blockers).join(", ")}.`;
        throw createRepoError(msg, "RESOURCE_LOCKED", [
          { field: "clusterId", reason: "host_has_active_workloads", message: msg },
        ]);
      }
    }

    let nextNodePoolId = host.nodePoolId;
    if (clusterChanged && host.nodePoolId !== null) {
      const [currentPool] = await tx
        .select({ id: nodePools.id, clusterId: nodePools.clusterId })
        .from(nodePools)
        .where(eq(nodePools.id, host.nodePoolId))
        .limit(1);
      if (!currentPool || currentPool.clusterId !== targetClusterId) {
        nextNodePoolId = null;
      }
    }

    let nextWireguardIp = host.wireguardIp;
    if (
      clusterChanged &&
      targetClusterRow !== null &&
      (host.wireguardIp !== null || host.transportMode === "remote-outbound")
    ) {
      const usedIpRows = await tx
        .select({ wireguardIp: hosts.wireguardIp })
        .from(hosts)
        .where(and(eq(hosts.clusterId, targetClusterRow.id), isNotNull(hosts.wireguardIp)));
      nextWireguardIp = allocateNextWireguardIp(
        targetClusterRow.wireguardCidr,
        usedIpRows
          .map((r) => r.wireguardIp)
          .filter((ip): ip is string => typeof ip === "string" && ip.length > 0),
        { preferControlPlaneAddress: host.transportMode === "local-uds" },
      );
    }

    const now = new Date();
    const [updatedHost] = await tx
      .update(hosts)
      .set({
        clusterId: targetClusterId,
        faultDomainId: targetFaultDomainId,
        nodePoolId: nextNodePoolId,
        nodeRoles: nextRoles,
        networkExposure: networkProfile.networkExposure,
        privateIpv4: networkProfile.privateIpv4,
        publicIpv4: networkProfile.publicIpv4,
        wireguardIp: nextWireguardIp,
        wireguardEndpoint: networkProfile.wireguardEndpoint,
        updatedAt: now,
      })
      .where(eq(hosts.id, hostId))
      .returning();

    return {
      host: updatedHost!,
      cluster: targetClusterRow ? mapCluster(targetClusterRow) : null,
      faultDomain: targetFaultDomainRow ? mapFaultDomain(targetFaultDomainRow) : null,
    };
  });
}

export async function checkHostDeletionBlockers(
  db: DatabaseExecutor,
  hostId: string,
): Promise<HostDeletionBlockers> {
  const [host] = await db
    .select({ id: hosts.id, transportMode: hosts.transportMode })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .limit(1);
  if (!host) {
    const msg = `Host '${hostId}' not found`;
    throw createRepoError(msg, "NOT_FOUND", [
      { field: "hostId", reason: "host_not_found", message: msg },
    ]);
  }

  const isControlPlane = host.transportMode === "local-uds";

  const [siteCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(sites)
    .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
    .where(eq(hostAllocations.hostId, hostId));

  const [appStackCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(appStacks)
    .innerJoin(hostAllocations, eq(appStacks.hostAllocationId, hostAllocations.id))
    .where(and(eq(hostAllocations.hostId, hostId), isNull(appStacks.deletedAt)));

  const [allocationCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(hostAllocations)
    .where(
      and(
        eq(hostAllocations.hostId, hostId),
        inArray(hostAllocations.status, ["pending", "active", "suspended"]),
      ),
    );

  const [replicaCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(workloadReplicas)
    .where(eq(workloadReplicas.hostId, hostId));

  const [siteReplicaCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(siteReplicas)
    .where(eq(siteReplicas.hostId, hostId));

  const siteCount = Number(siteCountRow?.count ?? 0);
  const appStackCount = Number(appStackCountRow?.count ?? 0);
  const activeAllocationCount = Number(allocationCountRow?.count ?? 0);
  const workloadReplicaCount = Number(replicaCountRow?.count ?? 0);
  const siteReplicaCount = Number(siteReplicaCountRow?.count ?? 0);

  return {
    hostId,
    isControlPlane,
    siteCount,
    appStackCount,
    activeAllocationCount,
    workloadReplicaCount,
    siteReplicaCount,
    hasBlockers:
      isControlPlane ||
      siteCount > 0 ||
      appStackCount > 0 ||
      activeAllocationCount > 0 ||
      workloadReplicaCount > 0 ||
      siteReplicaCount > 0,
  };
}

function hasActiveWorkloadBlockers(blockers: HostDeletionBlockers): boolean {
  return (
    blockers.siteCount > 0 ||
    blockers.appStackCount > 0 ||
    blockers.activeAllocationCount > 0 ||
    blockers.workloadReplicaCount > 0 ||
    blockers.siteReplicaCount > 0
  );
}

function formatActiveWorkloadParts(blockers: HostDeletionBlockers): string[] {
  const parts: string[] = [];
  if (blockers.siteCount > 0) parts.push(`${blockers.siteCount} site(s)`);
  if (blockers.appStackCount > 0) parts.push(`${blockers.appStackCount} app stack(s)`);
  if (blockers.activeAllocationCount > 0) {
    parts.push(`${blockers.activeAllocationCount} active allocation(s)`);
  }
  if (blockers.workloadReplicaCount > 0) {
    parts.push(`${blockers.workloadReplicaCount} HA workload replica(s)`);
  }
  if (blockers.siteReplicaCount > 0) {
    parts.push(`${blockers.siteReplicaCount} HA site replica(s)`);
  }
  return parts;
}

export function formatHostDeletionBlockerMessage(blockers: HostDeletionBlockers): string {
  if (blockers.isControlPlane) {
    return "The local Control Plane host cannot be deleted.";
  }
  const parts = formatActiveWorkloadParts(blockers);
  if (parts.length === 0) {
    return "Host has active workloads and cannot be deleted.";
  }
  return `Host cannot be deleted while it still has active resources: ${parts.join(", ")}.`;
}

export async function prepareHostForDecommissionTransactional(
  db: DatabaseExecutor,
  hostId: string,
): Promise<typeof hosts.$inferSelect> {
  return db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .for("update");
    if (!host) {
      const msg = `Host '${hostId}' not found`;
      throw createRepoError(msg, "NOT_FOUND", [
        { field: "hostId", reason: "host_not_found", message: msg },
      ]);
    }

    if (host.transportMode === "local-uds") {
      const msg = "The local Control Plane host cannot be deleted.";
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "hostId", reason: "host_is_control_plane", message: msg },
      ]);
    }

    const blockers = await checkHostDeletionBlockers(tx, hostId);
    if (hasActiveWorkloadBlockers(blockers)) {
      const msg = formatHostDeletionBlockerMessage(blockers);
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "hostId", reason: "host_has_active_workloads", message: msg },
      ]);
    }

    // Mark host drained while keeping enrollmentStatus='enrolled' so the remote host-agent
    // decommission RPC reply still authenticates and the scheduler cannot place new workloads.
    const [updated] = await tx
      .update(hosts)
      .set({
        status: "drained",
        updatedAt: new Date(),
      })
      .where(eq(hosts.id, hostId))
      .returning();

    return updated!;
  });
}

export async function deleteHostTransactional(
  db: DatabaseExecutor,
  hostId: string,
): Promise<typeof hosts.$inferSelect> {
  return db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .for("update");
    if (!host) {
      const msg = `Host '${hostId}' not found`;
      throw createRepoError(msg, "NOT_FOUND", [
        { field: "hostId", reason: "host_not_found", message: msg },
      ]);
    }

    if (host.transportMode === "local-uds") {
      const msg = "The local Control Plane host cannot be deleted.";
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "hostId", reason: "host_is_control_plane", message: msg },
      ]);
    }

    const blockers = await checkHostDeletionBlockers(tx, hostId);
    if (hasActiveWorkloadBlockers(blockers)) {
      const msg = formatHostDeletionBlockerMessage(blockers);
      throw createRepoError(msg, "RESOURCE_LOCKED", [
        { field: "hostId", reason: "host_has_active_workloads", message: msg },
      ]);
    }

    // Remove released host_allocations (and any soft-deleted app_stacks pinned to them) because
    // host_allocations.host_id is ON DELETE RESTRICT.
    const releasedAllocations = await tx
      .select({ id: hostAllocations.id })
      .from(hostAllocations)
      .where(and(eq(hostAllocations.hostId, hostId), eq(hostAllocations.status, "released")));
    if (releasedAllocations.length > 0) {
      const releasedIds = releasedAllocations.map((row) => row.id);
      const deletedStacks = await tx
        .select({ id: appStacks.id })
        .from(appStacks)
        .where(
          and(
            inArray(appStacks.hostAllocationId, releasedIds),
            isNotNull(appStacks.deletedAt),
          ),
        );
      if (deletedStacks.length > 0) {
        const deletedStackIds = deletedStacks.map((row) => row.id);
        await tx
          .update(appStackDomains)
          .set({ redirectToDomainId: null })
          .where(inArray(appStackDomains.stackId, deletedStackIds));
        await tx
          .delete(appStackDomains)
          .where(inArray(appStackDomains.stackId, deletedStackIds));
        await tx
          .update(appStacks)
          .set({ desiredRevisionId: null, appliedRevisionId: null })
          .where(inArray(appStacks.id, deletedStackIds));
        await tx
          .delete(appStackComponents)
          .where(inArray(appStackComponents.stackId, deletedStackIds));
        await tx
          .delete(appStackDeployments)
          .where(inArray(appStackDeployments.stackId, deletedStackIds));
        await tx.delete(appStacks).where(inArray(appStacks.id, deletedStackIds));
      }
      await tx.delete(hostAllocations).where(inArray(hostAllocations.id, releasedIds));
    }

    const [deleted] = await tx
      .delete(hosts)
      .where(eq(hosts.id, hostId))
      .returning();

    return deleted!;
  });
}

export async function listClusterWireguardPeers(
  db: DatabaseExecutor,
  clusterId: string,
): Promise<ClusterWireguardPeerRecord[]> {
  const rows = await db
    .select({
      id: hosts.id,
      hostname: hosts.hostname,
      transportMode: hosts.transportMode,
      nodeRoles: hosts.nodeRoles,
      networkExposure: hosts.networkExposure,
      ipv4Address: hosts.ipv4Address,
      privateIpv4: hosts.privateIpv4,
      publicIpv4: hosts.publicIpv4,
      wireguardPublicKey: hosts.wireguardPublicKey,
      wireguardIp: hosts.wireguardIp,
      wireguardEndpoint: hosts.wireguardEndpoint,
    })
    .from(hosts)
    .where(and(eq(hosts.clusterId, clusterId), eq(hosts.enrollmentStatus, "enrolled")))
    .orderBy(asc(hosts.wireguardIp), asc(hosts.id));

  return rows.map((row) => ({
    ...row,
    nodeRoles: [...row.nodeRoles],
  }));
}

export interface AcquireOrRenewControlPlaneLeaseInput {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly ttlMs: number;
  readonly now?: Date;
}

function leaseTimes(input: AcquireOrRenewControlPlaneLeaseInput) {
  const now = input.now ? sql`${input.now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
  return { now, expiresAt: sql`${now} + ${input.ttlMs} * interval '1 millisecond'` };
}

export async function acquireOrRenewControlPlaneLease(
  db: DatabaseExecutor,
  input: AcquireOrRenewControlPlaneLeaseInput,
): Promise<{ readonly acquired: boolean; readonly lease: ControlPlaneLeaseRecord }> {
  if (!input.leaseKey.trim() || !input.holderId.trim()) {
    throw createRepoError("leaseKey and holderId must be non-empty", "VALIDATION_ERROR");
  }
  if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
    throw createRepoError("ttlMs must be a positive integer", "VALIDATION_ERROR");
  }

  const { now, expiresAt } = leaseTimes(input);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const wonRows = await db
      .insert(controlPlaneLeases)
      .values({
        leaseKey: input.leaseKey,
        holderId: input.holderId,
        fencingToken: 1,
        acquiredAt: now,
        expiresAt,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: controlPlaneLeases.leaseKey,
        set: {
          holderId: input.holderId,
          fencingToken: sql`CASE WHEN ${controlPlaneLeases.holderId} <> ${input.holderId} OR ${controlPlaneLeases.expiresAt} <= ${now} THEN ${controlPlaneLeases.fencingToken} + 1 ELSE ${controlPlaneLeases.fencingToken} END`,
          acquiredAt: sql`CASE WHEN ${controlPlaneLeases.holderId} <> ${input.holderId} OR ${controlPlaneLeases.expiresAt} <= ${now} THEN ${now} ELSE ${controlPlaneLeases.acquiredAt} END`,
          expiresAt,
          updatedAt: now,
        },
        setWhere: sql`${controlPlaneLeases.holderId} = ${input.holderId} OR ${controlPlaneLeases.expiresAt} <= ${now}`,
      })
      .returning();

    const won = wonRows[0];
    if (won) {
      return {
        acquired: true,
        lease: mapControlPlaneLease(won),
      };
    }

    const [existing] = await db
      .select()
      .from(controlPlaneLeases)
      .where(eq(controlPlaneLeases.leaseKey, input.leaseKey))
      .limit(1);

    if (existing) {
      return {
        acquired: false,
        lease: mapControlPlaneLease(existing),
      };
    }
  }

  throw createRepoError(`Unable to resolve lease '${input.leaseKey}'`, "INTERNAL_ERROR");
}

/** Extend only the original, still-live lease. A delayed heartbeat must never reacquire it. */
export async function renewControlPlaneLease(
  db: DatabaseExecutor,
  input: AcquireOrRenewControlPlaneLeaseInput & { readonly fencingToken: number },
): Promise<Date | undefined> {
  const { now, expiresAt } = leaseTimes(input);
  const [renewed] = await db.update(controlPlaneLeases)
    .set({ updatedAt: now, expiresAt })
    .where(and(
      eq(controlPlaneLeases.leaseKey, input.leaseKey),
      eq(controlPlaneLeases.holderId, input.holderId),
      eq(controlPlaneLeases.fencingToken, input.fencingToken),
      gt(controlPlaneLeases.expiresAt, now),
    ))
    .returning({ expiresAt: controlPlaneLeases.expiresAt });
  return renewed?.expiresAt;
}

export async function releaseControlPlaneLease(
  db: DatabaseExecutor,
  leaseKey: string,
  holderId: string,
): Promise<boolean> {
  const epochZero = new Date(0);
  const now = new Date();
  const updated = await db
    .update(controlPlaneLeases)
    .set({
      expiresAt: epochZero,
      updatedAt: now,
    })
    .where(
      and(
        eq(controlPlaneLeases.leaseKey, leaseKey),
        eq(controlPlaneLeases.holderId, holderId),
        gt(controlPlaneLeases.expiresAt, epochZero),
      ),
    )
    .returning({ leaseKey: controlPlaneLeases.leaseKey });

  return updated.length > 0;
}

export interface RecordAuthRateLimitHitInput {
  readonly bucketKey: string;
  readonly windowMs: number;
  readonly maxHits: number;
  readonly lockMs?: number;
  readonly now?: Date;
}

export interface AuthRateLimitResult {
  readonly allowed: boolean;
  readonly hitCount: number;
  readonly lockedUntil: Date | null;
}

export async function recordAuthRateLimitHit(
  db: DatabaseExecutor,
  input: RecordAuthRateLimitHitInput,
): Promise<AuthRateLimitResult> {
  if (!input.bucketKey.trim()) {
    throw createRepoError("bucketKey must be non-empty", "VALIDATION_ERROR");
  }
  if (!Number.isInteger(input.windowMs) || input.windowMs <= 0) {
    throw createRepoError("windowMs must be a positive integer", "VALIDATION_ERROR");
  }
  if (!Number.isInteger(input.maxHits) || input.maxHits < 0) {
    throw createRepoError("maxHits must be a non-negative integer", "VALIDATION_ERROR");
  }
  if (input.lockMs !== undefined && (!Number.isInteger(input.lockMs) || input.lockMs < 0)) {
    throw createRepoError("lockMs must be a non-negative integer", "VALIDATION_ERROR");
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() - input.windowMs).toISOString();
  const lockUntil = input.lockMs && input.lockMs > 0 ? new Date(now.getTime() + input.lockMs) : null;
  const lockUntilIso = lockUntil ? lockUntil.toISOString() : null;

  const isLockedExpr = sql`(${authRateLimits.lockedUntil} IS NOT NULL AND ${authRateLimits.lockedUntil} > ${nowIso}::timestamptz)`;
  const isResetExpr = sql`(NOT ${isLockedExpr} AND (${authRateLimits.windowStartedAt} <= ${cutoffIso}::timestamptz OR ${authRateLimits.lockedUntil} IS NOT NULL))`;
  const nextHitsExpr = sql`CASE WHEN ${isLockedExpr} THEN ${authRateLimits.hitCount} WHEN ${isResetExpr} THEN 1 ELSE ${authRateLimits.hitCount} + 1 END`;

  const [row] = await db
    .insert(authRateLimits)
    .values({
      bucketKey: input.bucketKey,
      windowStartedAt: now,
      hitCount: 1,
      lockedUntil: 1 > input.maxHits ? lockUntil : null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: authRateLimits.bucketKey,
      set: {
        windowStartedAt: sql`CASE WHEN ${isLockedExpr} THEN ${authRateLimits.windowStartedAt} WHEN ${isResetExpr} THEN ${nowIso}::timestamptz ELSE ${authRateLimits.windowStartedAt} END`,
        hitCount: nextHitsExpr,
        lockedUntil: sql`CASE WHEN ${isLockedExpr} THEN ${authRateLimits.lockedUntil} WHEN (${nextHitsExpr}) > ${input.maxHits} THEN ${lockUntilIso}::timestamptz ELSE NULL END`,
        updatedAt: now,
      },
    })
    .returning();

  const isLocked = row!.lockedUntil !== null && row!.lockedUntil.getTime() > now.getTime();
  return {
    allowed: !isLocked && row!.hitCount <= input.maxHits,
    hitCount: row!.hitCount,
    lockedUntil: row!.lockedUntil,
  };
}

export async function isAuthRateLimited(
  db: DatabaseExecutor,
  bucketKey: string,
  now: Date = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select({ lockedUntil: authRateLimits.lockedUntil })
    .from(authRateLimits)
    .where(
      and(
        eq(authRateLimits.bucketKey, bucketKey),
        isNotNull(authRateLimits.lockedUntil),
        gt(authRateLimits.lockedUntil, now),
      ),
    )
    .limit(1);

  return row !== undefined;
}

export async function pruneExpiredAuthRateLimits(
  db: DatabaseExecutor,
  olderThanMs: number,
  now: Date = new Date(),
): Promise<number> {
  if (!Number.isInteger(olderThanMs) || olderThanMs < 0) {
    throw createRepoError("olderThanMs must be a non-negative integer", "VALIDATION_ERROR");
  }
  const cutoff = new Date(now.getTime() - olderThanMs);
  const deleted = await db
    .delete(authRateLimits)
    .where(
      and(
        lt(authRateLimits.updatedAt, cutoff),
        or(isNull(authRateLimits.lockedUntil), lte(authRateLimits.lockedUntil, now)),
      ),
    )
    .returning({ bucketKey: authRateLimits.bucketKey });

  return deleted.length;
}
