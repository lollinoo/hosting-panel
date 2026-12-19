import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import type {
  AppStackStatus,
  CertStatus,
  DomainStatus,
  ErrorCode,
  HaTier,
  HostStatus,
  NodeNetworkExposure,
  NodeRole,
  NodeTransportMode,
  ServiceDesiredStatus,
  SiteHostRoute,
  SiteStatus,
  TlsCertMode,
} from "@hosting-panel/contracts";
import type { DatabaseExecutor } from "./client.js";
import {
  appStackDomains,
  appStacks,
  domains,
  hostAllocations,
  hosts,
  hostUpstreamPorts,
  serviceInstances,
  siteReplicas,
  sites,
  workloadReplicas,
} from "./schema.js";

export const HOST_UPSTREAM_PORT_MIN = 18000;
export const HOST_UPSTREAM_PORT_MAX = 27999;
const HOST_UPSTREAM_PORT_SPAN = HOST_UPSTREAM_PORT_MAX - HOST_UPSTREAM_PORT_MIN + 1;

export type HostUpstreamWorkloadKind = "site" | "app_stack";

export interface HostUpstreamPortRow {
  readonly id: string;
  readonly hostId: string;
  readonly workloadKind: HostUpstreamWorkloadKind;
  readonly workloadId: string;
  readonly componentKey: string;
  readonly internalPort: number;
  readonly publishedPort: number;
  readonly createdAt: Date;
}

export interface AllocateHostUpstreamPortInput {
  readonly hostId: string;
  readonly workloadKind: HostUpstreamWorkloadKind;
  readonly workloadId: string;
  readonly componentKey?: string;
  readonly internalPort?: number;
}

export interface GetHostUpstreamPortInput {
  readonly hostId: string;
  readonly workloadKind: HostUpstreamWorkloadKind;
  readonly workloadId: string;
  readonly componentKey?: string;
  readonly internalPort?: number;
}

export interface ClusterEdgeHostRecord {
  readonly id: string;
  readonly hostname: string;
  readonly status: HostStatus;
  readonly enrollmentStatus: "pending" | "enrolled" | "revoked";
  readonly transportMode: NodeTransportMode;
  readonly nodeRoles: NodeRole[];
  readonly networkExposure: NodeNetworkExposure;
  readonly wireguardIp: string | null;
  readonly clusterId: string | null;
}

export interface ClusterEdgeSiteDomainRecord {
  readonly hostname: string;
  readonly status: DomainStatus;
  readonly certStatus: CertStatus;
  readonly certMode: TlsCertMode;
  readonly isPrimary: boolean;
}

export interface ClusterEdgeSiteRecord {
  readonly hostId: string;
  readonly siteId: string;
  readonly haTier: HaTier;
  readonly status: SiteStatus;
  readonly serviceDesiredStatus: ServiceDesiredStatus | null;
  readonly appliedRoutes: SiteHostRoute[] | null;
  readonly domains: ClusterEdgeSiteDomainRecord[];
  readonly upstreamPorts: HostUpstreamPortRow[];
}

export interface ClusterEdgeAppStackDomainRecord {
  readonly hostname: string;
  readonly componentKey: string;
  readonly internalPort: number;
  readonly certStatus: CertStatus;
  readonly removalRequestedAt: Date | null;
}

export interface ClusterEdgeAppStackRecord {
  readonly hostId: string;
  readonly stackId: string;
  readonly status: AppStackStatus;
  readonly appStackDomains: ClusterEdgeAppStackDomainRecord[];
  readonly upstreamPorts: HostUpstreamPortRow[];
}

export interface ClusterEdgeWorkloads {
  readonly hosts: ClusterEdgeHostRecord[];
  readonly sites: ClusterEdgeSiteRecord[];
  readonly appStacks: ClusterEdgeAppStackRecord[];
}

function createRepoError(message: string, code: ErrorCode): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function normalizePortTarget(input: {
  readonly hostId: string;
  readonly workloadKind: HostUpstreamWorkloadKind;
  readonly workloadId: string;
  readonly componentKey?: string;
  readonly internalPort?: number;
}): {
  readonly hostId: string;
  readonly workloadKind: HostUpstreamWorkloadKind;
  readonly workloadId: string;
  readonly componentKey: string;
  readonly internalPort: number;
} {
  const hostId = input.hostId.trim();
  if (!hostId) {
    throw createRepoError("hostId must not be empty.", "VALIDATION_ERROR");
  }
  if (input.workloadKind !== "site" && input.workloadKind !== "app_stack") {
    throw createRepoError(`Invalid workloadKind '${String(input.workloadKind)}'.`, "VALIDATION_ERROR");
  }
  const workloadId = input.workloadId.trim();
  if (!workloadId) {
    throw createRepoError("workloadId must not be empty.", "VALIDATION_ERROR");
  }
  const componentKey = (input.componentKey ?? "main").trim();
  if (!componentKey) {
    throw createRepoError("componentKey must not be empty.", "VALIDATION_ERROR");
  }
  const internalPort = input.internalPort ?? 80;
  if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) {
    throw createRepoError("internalPort must be an integer between 1 and 65535.", "VALIDATION_ERROR");
  }
  return { hostId, workloadKind: input.workloadKind, workloadId, componentKey, internalPort };
}

function mapPortRow(row: typeof hostUpstreamPorts.$inferSelect): HostUpstreamPortRow {
  return {
    id: row.id,
    hostId: row.hostId,
    workloadKind: row.workloadKind,
    workloadId: row.workloadId,
    componentKey: row.componentKey,
    internalPort: row.internalPort,
    publishedPort: row.publishedPort,
    createdAt: row.createdAt,
  };
}

function computeStartOffset(
  workloadKind: HostUpstreamWorkloadKind,
  workloadId: string,
  componentKey: string,
  internalPort: number,
): number {
  return (
    createHash("sha256")
      .update(`${workloadKind}:${workloadId}:${componentKey}:${internalPort}`, "utf8")
      .digest()
      .readUInt32BE(0) % HOST_UPSTREAM_PORT_SPAN
  );
}

/**
 * Deterministically and idempotently allocates a per-host published WireGuard upstream port
 * in [18000, 27999]. Serializes allocations per host via a row lock on `hosts`.
 */
export async function allocateHostUpstreamPort(
  db: DatabaseExecutor,
  input: AllocateHostUpstreamPortInput,
): Promise<HostUpstreamPortRow> {
  const target = normalizePortTarget(input);

  return db.transaction(async (tx) => {
    // Lock the host row so concurrent allocations for the same host pick distinct ports without retry storms.
    const [hostRow] = await tx
      .select({ id: hosts.id })
      .from(hosts)
      .where(eq(hosts.id, target.hostId))
      .for("update");
    if (!hostRow) {
      throw createRepoError(`Host '${target.hostId}' not found.`, "NOT_FOUND");
    }

    const [existing] = await tx
      .select()
      .from(hostUpstreamPorts)
      .where(
        and(
          eq(hostUpstreamPorts.hostId, target.hostId),
          eq(hostUpstreamPorts.workloadKind, target.workloadKind),
          eq(hostUpstreamPorts.workloadId, target.workloadId),
          eq(hostUpstreamPorts.componentKey, target.componentKey),
          eq(hostUpstreamPorts.internalPort, target.internalPort),
        ),
      );
    if (existing) {
      return mapPortRow(existing);
    }

    const usedRows = await tx
      .select({ publishedPort: hostUpstreamPorts.publishedPort })
      .from(hostUpstreamPorts)
      .where(eq(hostUpstreamPorts.hostId, target.hostId));
    const usedPorts = new Set<number>(usedRows.map((row) => row.publishedPort));

    const startOffset = computeStartOffset(
      target.workloadKind,
      target.workloadId,
      target.componentKey,
      target.internalPort,
    );
    let chosenPort: number | null = null;
    for (let offset = 0; offset < HOST_UPSTREAM_PORT_SPAN; offset += 1) {
      const candidate = HOST_UPSTREAM_PORT_MIN + ((startOffset + offset) % HOST_UPSTREAM_PORT_SPAN);
      if (!usedPorts.has(candidate)) {
        chosenPort = candidate;
        break;
      }
    }

    if (chosenPort === null) {
      throw createRepoError(
        `All host upstream ports (${HOST_UPSTREAM_PORT_MIN}-${HOST_UPSTREAM_PORT_MAX}) are exhausted on host '${target.hostId}'.`,
        "HOST_UPSTREAM_PORTS_EXHAUSTED",
      );
    }

    const [inserted] = await tx
      .insert(hostUpstreamPorts)
      .values({
        id: `hup_${randomUUID()}`,
        hostId: target.hostId,
        workloadKind: target.workloadKind,
        workloadId: target.workloadId,
        componentKey: target.componentKey,
        internalPort: target.internalPort,
        publishedPort: chosenPort,
      })
      .returning();
    if (!inserted) {
      throw createRepoError("Failed to insert host upstream port allocation.", "INTERNAL_ERROR");
    }
    return mapPortRow(inserted);
  });
}

export async function getHostUpstreamPort(
  db: DatabaseExecutor,
  input: GetHostUpstreamPortInput,
): Promise<HostUpstreamPortRow | null> {
  const target = normalizePortTarget(input);
  const [row] = await db
    .select()
    .from(hostUpstreamPorts)
    .where(
      and(
        eq(hostUpstreamPorts.hostId, target.hostId),
        eq(hostUpstreamPorts.workloadKind, target.workloadKind),
        eq(hostUpstreamPorts.workloadId, target.workloadId),
        eq(hostUpstreamPorts.componentKey, target.componentKey),
        eq(hostUpstreamPorts.internalPort, target.internalPort),
      ),
    );
  return row ? mapPortRow(row) : null;
}

export async function listHostUpstreamPortsForWorkload(
  db: DatabaseExecutor,
  workloadKind: HostUpstreamWorkloadKind,
  workloadId: string,
): Promise<HostUpstreamPortRow[]> {
  const rows = await db
    .select()
    .from(hostUpstreamPorts)
    .where(
      and(
        eq(hostUpstreamPorts.workloadKind, workloadKind),
        eq(hostUpstreamPorts.workloadId, workloadId),
      ),
    )
    .orderBy(
      asc(hostUpstreamPorts.componentKey),
      asc(hostUpstreamPorts.internalPort),
      asc(hostUpstreamPorts.hostId),
    );
  return rows.map(mapPortRow);
}

export async function listHostUpstreamPortsForHost(
  db: DatabaseExecutor,
  hostId: string,
): Promise<HostUpstreamPortRow[]> {
  const rows = await db
    .select()
    .from(hostUpstreamPorts)
    .where(eq(hostUpstreamPorts.hostId, hostId))
    .orderBy(asc(hostUpstreamPorts.publishedPort));
  return rows.map(mapPortRow);
}

export async function releaseHostUpstreamPortsForWorkload(
  db: DatabaseExecutor,
  workloadKind: HostUpstreamWorkloadKind,
  workloadId: string,
  hostId?: string,
): Promise<number> {
  const conditions = [
    eq(hostUpstreamPorts.workloadKind, workloadKind),
    eq(hostUpstreamPorts.workloadId, workloadId),
  ];
  if (hostId !== undefined) {
    conditions.push(eq(hostUpstreamPorts.hostId, hostId));
  }
  const deleted = await db
    .delete(hostUpstreamPorts)
    .where(and(...conditions))
    .returning({ id: hostUpstreamPorts.id });
  return deleted.length;
}

function appendGrouped<T>(map: Map<string, T[]>, key: string, item: T): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(item);
  } else {
    map.set(key, [item]);
  }
}

function collectUpstreamPortsForHosts(
  primaryHostId: string,
  replicaHostIds: readonly string[],
  workloadKind: HostUpstreamWorkloadKind,
  workloadId: string,
  portsByHostAndWorkload: Map<string, HostUpstreamPortRow[]>,
): HostUpstreamPortRow[] {
  const hostIdsToCheck = new Set<string>([primaryHostId, ...replicaHostIds]);
  const seenPortIds = new Set<string>();
  const ports: HostUpstreamPortRow[] = [];
  for (const hostId of hostIdsToCheck) {
    const hostPorts = portsByHostAndWorkload.get(`${hostId}:${workloadKind}:${workloadId}`);
    if (!hostPorts) {
      continue;
    }
    for (const port of hostPorts) {
      if (!seenPortIds.has(port.id)) {
        seenPortIds.add(port.id);
        ports.push(port);
      }
    }
  }
  return ports;
}

/**
 * Loads cluster topology, non-deleted sites, non-deleted app stacks, their routable domains,
 * and their allocated upstream ports in bounded batch queries (no N+1 queries).
 */
export async function listClusterEdgeWorkloads(
  db: DatabaseExecutor,
  clusterId: string,
): Promise<ClusterEdgeWorkloads> {
  const clusterHosts = await db
    .select({
      id: hosts.id,
      hostname: hosts.hostname,
      status: hosts.status,
      enrollmentStatus: hosts.enrollmentStatus,
      transportMode: hosts.transportMode,
      nodeRoles: hosts.nodeRoles,
      networkExposure: hosts.networkExposure,
      wireguardIp: hosts.wireguardIp,
      clusterId: hosts.clusterId,
    })
    .from(hosts)
    .where(eq(hosts.clusterId, clusterId))
    .orderBy(asc(hosts.id));

  if (clusterHosts.length === 0) {
    return { hosts: [], sites: [], appStacks: [] };
  }

  const hostIds = clusterHosts.map((host) => host.id);

  // Match site-sftp-users-repository ordering: earliest service instance represents the site's desired state.
  const firstServiceSq = db
    .selectDistinctOn([serviceInstances.siteId], {
      siteId: serviceInstances.siteId,
      desiredStatus: serviceInstances.desiredStatus,
    })
    .from(serviceInstances)
    .orderBy(asc(serviceInstances.siteId), asc(serviceInstances.createdAt), asc(serviceInstances.id))
    .as("first_service");

  const [siteRows, appStackRows, portRows] = await Promise.all([
    db
      .select({
        hostId: hostAllocations.hostId,
        siteId: sites.id,
        haTier: sites.haTier,
        status: sites.status,
        serviceDesiredStatus: firstServiceSq.desiredStatus,
        appliedRoutes: sites.appliedRoutes,
      })
      .from(sites)
      .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .leftJoin(firstServiceSq, eq(firstServiceSq.siteId, sites.id))
      .where(inArray(hostAllocations.hostId, hostIds))
      .orderBy(asc(sites.id)),
    db
      .select({
        hostId: hostAllocations.hostId,
        stackId: appStacks.id,
        status: appStacks.status,
      })
      .from(appStacks)
      .innerJoin(hostAllocations, eq(appStacks.hostAllocationId, hostAllocations.id))
      .where(
        and(
          inArray(hostAllocations.hostId, hostIds),
          isNull(appStacks.deletedAt),
          ne(appStacks.status, "deleted"),
        ),
      )
      .orderBy(asc(appStacks.id)),
    db
      .select()
      .from(hostUpstreamPorts)
      .where(inArray(hostUpstreamPorts.hostId, hostIds))
      .orderBy(
        asc(hostUpstreamPorts.componentKey),
        asc(hostUpstreamPorts.internalPort),
        asc(hostUpstreamPorts.hostId),
      ),
  ]);

  const siteIds = siteRows.map((row) => row.siteId);
  const stackIds = appStackRows.map((row) => row.stackId);

  const [siteDomainRows, appStackDomainRows, runningSiteReplicaRows, runningStackReplicaRows] =
    await Promise.all([
      siteIds.length > 0
        ? db
            .select({
              siteId: domains.siteId,
              hostname: domains.hostname,
              status: domains.status,
              certStatus: domains.certStatus,
              certMode: domains.certMode,
              isPrimary: domains.isPrimary,
            })
            .from(domains)
            .where(and(inArray(domains.siteId, siteIds), eq(domains.status, "active")))
            .orderBy(asc(domains.hostname))
        : Promise.resolve([]),
      stackIds.length > 0
        ? db
            .select({
              stackId: appStackDomains.stackId,
              hostname: appStackDomains.hostname,
              componentKey: appStackDomains.componentKey,
              internalPort: appStackDomains.internalPort,
              certStatus: appStackDomains.certStatus,
              removalRequestedAt: appStackDomains.removalRequestedAt,
            })
            .from(appStackDomains)
            .where(inArray(appStackDomains.stackId, stackIds))
            .orderBy(asc(appStackDomains.hostname))
        : Promise.resolve([]),
      siteIds.length > 0
        ? db
            .select({
              siteId: siteReplicas.siteId,
              hostId: siteReplicas.hostId,
            })
            .from(siteReplicas)
            .where(and(inArray(siteReplicas.siteId, siteIds), eq(siteReplicas.status, "running")))
            .orderBy(asc(siteReplicas.siteId), asc(siteReplicas.replicaIndex))
        : Promise.resolve([]),
      stackIds.length > 0
        ? db
            .select({
              stackId: workloadReplicas.stackId,
              hostId: workloadReplicas.hostId,
            })
            .from(workloadReplicas)
            .where(
              and(inArray(workloadReplicas.stackId, stackIds), eq(workloadReplicas.status, "running")),
            )
            .orderBy(asc(workloadReplicas.stackId), asc(workloadReplicas.replicaIndex))
        : Promise.resolve([]),
    ]);

  const domainsBySite = new Map<string, ClusterEdgeSiteDomainRecord[]>();
  for (const row of siteDomainRows) {
    appendGrouped(domainsBySite, row.siteId, {
      hostname: row.hostname,
      status: row.status,
      certStatus: row.certStatus,
      certMode: row.certMode,
      isPrimary: row.isPrimary,
    });
  }

  const domainsByStack = new Map<string, ClusterEdgeAppStackDomainRecord[]>();
  for (const row of appStackDomainRows) {
    appendGrouped(domainsByStack, row.stackId, {
      hostname: row.hostname,
      componentKey: row.componentKey,
      internalPort: row.internalPort,
      certStatus: row.certStatus,
      removalRequestedAt: row.removalRequestedAt,
    });
  }

  const replicaHostsBySite = new Map<string, string[]>();
  for (const row of runningSiteReplicaRows) {
    appendGrouped(replicaHostsBySite, row.siteId, row.hostId);
  }

  const replicaHostsByStack = new Map<string, string[]>();
  for (const row of runningStackReplicaRows) {
    appendGrouped(replicaHostsByStack, row.stackId, row.hostId);
  }

  // Key by hostId as well so ports allocated on one host are only paired with its primary host or a running replica host.
  const portsByHostAndWorkload = new Map<string, HostUpstreamPortRow[]>();
  for (const row of portRows) {
    const hostWorkloadGroup = `${row.hostId}:${row.workloadKind}:${row.workloadId}`;
    appendGrouped(portsByHostAndWorkload, hostWorkloadGroup, mapPortRow(row));
  }

  return {
    hosts: clusterHosts,
    sites: siteRows.map((row) => ({
      hostId: row.hostId,
      siteId: row.siteId,
      haTier: row.haTier,
      status: row.status,
      serviceDesiredStatus: row.serviceDesiredStatus ?? null,
      appliedRoutes: row.appliedRoutes ?? null,
      domains: domainsBySite.get(row.siteId) ?? [],
      upstreamPorts: collectUpstreamPortsForHosts(
        row.hostId,
        replicaHostsBySite.get(row.siteId) ?? [],
        "site",
        row.siteId,
        portsByHostAndWorkload,
      ),
    })),
    appStacks: appStackRows.map((row) => ({
      hostId: row.hostId,
      stackId: row.stackId,
      status: row.status,
      appStackDomains: domainsByStack.get(row.stackId) ?? [],
      upstreamPorts: collectUpstreamPortsForHosts(
        row.hostId,
        replicaHostsByStack.get(row.stackId) ?? [],
        "app_stack",
        row.stackId,
        portsByHostAndWorkload,
      ),
    })),
  };
}
