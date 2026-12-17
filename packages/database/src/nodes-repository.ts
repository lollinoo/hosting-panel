import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  NODE_ROLES,
  isValidWireguardIpv4Cidr,
  type ErrorCode,
  type NodeEnrollmentStatus,
  type NodeRole,
} from "@hosting-panel/contracts";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import {
  authRateLimits,
  clusters,
  controlPlaneLeases,
  faultDomains,
  hosts,
  nodeEnrollments,
  nodePools,
  platformInstallations,
} from "./schema.js";

export const DEFAULT_CLUSTER_ID = "cluster_default";
export const DEFAULT_FAULT_DOMAIN_ID = "fd_default";
export const DEFAULT_CLUSTER_WIREGUARD_CIDR = "10.200.0.0/16";
const DEFAULT_NODE_POOL_ID = "pool_default";
const DEFAULT_INSTALLATION_ID = "inst_local_01";

const VALID_NODE_ROLE_SET: ReadonlySet<string> = new Set(NODE_ROLES);
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function generatePrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function createRepoError(message: string, code: ErrorCode): Error {
  const err = new Error(message);
  (err as unknown as { code: ErrorCode }).code = code;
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

function allocateNextWireguardIp(cidr: string, existingIps: readonly string[]): string {
  const { network, broadcast } = parseWireguardCidr(cidr);
  const used = new Set<number>();
  for (const ip of existingIps) {
    const parsed = ipv4ToUint32(ip);
    if (parsed !== null) {
      used.add(parsed);
    }
  }
  // Reserve network + 1 (.1) for the Control Plane endpoint; nodes start at network + 2 (.2).
  for (let candidate = network + 2; candidate < broadcast; candidate += 1) {
    if (!used.has(candidate)) {
      return uint32ToIpv4(candidate);
    }
  }
  throw createRepoError(
    `No available WireGuard IP addresses remaining in CIDR '${cidr}'`,
    "QUOTA_EXCEEDED",
  );
}

export interface ClusterRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly wireguardCidr: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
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
    wireguardCidr: row.wireguardCidr,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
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
  readonly wireguardCidr?: string;
}

export async function createCluster(
  db: DatabaseExecutor,
  input: CreateClusterInput,
): Promise<ClusterRecord> {
  const wireguardCidr = input.wireguardCidr ?? DEFAULT_CLUSTER_WIREGUARD_CIDR;
  if (!isValidWireguardIpv4Cidr(wireguardCidr)) {
    throw createRepoError(`Invalid WireGuard CIDR '${wireguardCidr}'`, "VALIDATION_ERROR");
  }
  const now = new Date();
  const id = input.id ?? generatePrefixedId("cls");
  try {
    const [inserted] = await db
      .insert(clusters)
      .values({
        id,
        name: input.name.trim(),
        slug: input.slug.trim(),
        wireguardCidr,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return mapCluster(inserted!);
  } catch (err) {
    if (extractPgUniqueConstraintText(err) !== null) {
      throw createRepoError(`Cluster slug '${input.slug}' already exists`, "ALREADY_EXISTS");
    }
    throw err;
  }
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
    throw createRepoError(`Cluster '${input.clusterId}' not found`, "NOT_FOUND");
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
    throw createRepoError(`Cluster '${input.clusterId}' not found`, "NOT_FOUND");
  }
  const faultDomain = await findFaultDomainById(db, input.faultDomainId);
  if (!faultDomain) {
    throw createRepoError(`Fault domain '${input.faultDomainId}' not found`, "NOT_FOUND");
  }
  if (faultDomain.clusterId !== cluster.id) {
    throw createRepoError(
      `Fault domain '${faultDomain.id}' does not belong to cluster '${cluster.id}'`,
      "VALIDATION_ERROR",
    );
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
    throw createRepoError(`Node enrollment '${id}' not found`, "NOT_FOUND");
  }
  if (existing.status === "revoked") {
    return mapNodeEnrollment(existing);
  }
  throw createRepoError(
    `Node enrollment '${id}' cannot be revoked from status '${existing.status}'`,
    "VALIDATION_ERROR",
  );
}

export interface ConsumeNodeEnrollmentInput {
  readonly token: string;
  readonly hostname: string;
  readonly ipv4Address: string;
  readonly ipv6Address?: string | null;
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
          nodePoolId: DEFAULT_NODE_POOL_ID,
          nodeRoles: [...enrollment.intendedRoles],
          transportMode: "remote-outbound",
          wireguardPublicKey: input.wireguardPublicKey,
          wireguardIp,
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

export interface AcquireOrRenewControlPlaneLeaseInput {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly ttlMs: number;
  readonly now?: Date;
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

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + input.ttlMs);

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
          fencingToken: sql`CASE WHEN ${controlPlaneLeases.holderId} <> ${input.holderId} OR ${controlPlaneLeases.expiresAt} <= ${nowIso}::timestamptz THEN ${controlPlaneLeases.fencingToken} + 1 ELSE ${controlPlaneLeases.fencingToken} END`,
          acquiredAt: sql`CASE WHEN ${controlPlaneLeases.holderId} <> ${input.holderId} OR ${controlPlaneLeases.expiresAt} <= ${nowIso}::timestamptz THEN ${nowIso}::timestamptz ELSE ${controlPlaneLeases.acquiredAt} END`,
          expiresAt,
          updatedAt: now,
        },
        setWhere: sql`${controlPlaneLeases.holderId} = ${input.holderId} OR ${controlPlaneLeases.expiresAt} <= ${nowIso}::timestamptz`,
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
