import { isIPv4 } from "node:net";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  DnsFailoverRecordDtoSchema,
  EdgeDnsVerifyResultDtoSchema,
  STRICT_RFC_HOSTNAME_REGEX,
  UpsertDnsFailoverRecordRequestSchema,
  isPublicRoutableIpv4,
  type DnsFailoverHealthStatus,
  type DnsFailoverMode,
  type DnsFailoverRecordDto,
  type DnsProvider,
  type EdgeDnsAdapterMode,
  type EdgeDnsVerifyDiffDto,
  type EdgeDnsVerifyResultDto,
  type EdgeDnsVerifyStatus,
  type EdgeSlaLevel,
  type HostStatus,
  type NodeNetworkExposure,
  type NodeTransportMode,
  type UpsertDnsFailoverRecordRequest,
} from "@hosting-panel/contracts";
import {
  and,
  clusters,
  deleteDnsFailoverRecord,
  eq,
  findDnsFailoverRecordById,
  isNull,
  listDnsFailoverRecords,
  listEdgeNodes,
  organizations,
  updateDnsFailoverSyncResult,
  upsertDnsFailoverRecord,
  type DatabaseClient,
  type DnsFailoverRecord,
  type EdgeNodeRecord,
} from "@hosting-panel/database";
import { ControlPlaneError, sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

export const DNS_RECORD_SYNC_PORT_TOKEN = Symbol.for("hosting-panel.api.dnsRecordSyncPort");

export const DNS_SYNC_SKIPPED_ALL_DOWN = "DNS sync skipped because no healthy Edge is available.";

export interface DnsRecordSyncResult {
  readonly providerRecordIds?: Record<string, string>;
  readonly skipped?: boolean;
}

export interface DnsSyncPortAdapterStatus {
  readonly adapterMode: EdgeDnsAdapterMode;
  readonly provider: DnsProvider | null;
  readonly liveSyncReady: boolean;
  readonly providerUpdatedAt?: Date;
}

export interface DnsRecordVerifyPortResult {
  readonly adapterMode: EdgeDnsAdapterMode;
  readonly status: EdgeDnsVerifyStatus;
  readonly provider: DnsProvider | null;
  readonly verified: boolean;
  readonly inSync: boolean;
  readonly zoneName: string | null;
  readonly remoteIps: readonly string[];
  readonly diff: EdgeDnsVerifyDiffDto;
  readonly error: string | null;
}

export interface DnsRecordSyncPort {
  syncARecords(
    hostname: string,
    ips: readonly string[],
    ttlSeconds: number,
  ): Promise<DnsRecordSyncResult | void>;
  getAdapterStatus?(): Promise<DnsSyncPortAdapterStatus>;
  verifyARecords?(
    hostname: string,
    desiredIps: readonly string[],
    ttlSeconds: number,
  ): Promise<DnsRecordVerifyPortResult>;
}

export interface EdgeFailoverCandidateNode {
  readonly id: string;
  readonly hostname: string;
  readonly ipv4Address: string;
  readonly networkExposure?: NodeNetworkExposure;
  readonly privateIpv4?: string | null;
  readonly publicIpv4?: string | null;
  readonly status: HostStatus;
  readonly enrollmentStatus: "pending" | "enrolled" | "revoked";
  readonly transportMode: NodeTransportMode;
  readonly faultDomainId: string | null;
  readonly tunnelConnected?: boolean;
}

export interface EvaluateEdgeFailoverPlanInput {
  readonly mode: DnsFailoverMode;
  readonly ttlSeconds: number;
  readonly edgeNodes: readonly EdgeFailoverCandidateNode[];
}

export interface EdgeFailoverPlan {
  readonly activeIps: string[];
  readonly healthyEdgeCount: number;
  readonly totalEdgeCount: number;
  readonly distinctFaultDomains: number;
  readonly healthStatus: DnsFailoverHealthStatus;
  readonly slaLevel: EdgeSlaLevel;
  readonly slaNotice: string;
}

export interface ZoneFailoverRecordInput {
  readonly hostname: string;
  readonly ttlSeconds: number;
  readonly activeIps: readonly string[];
}

export interface ZoneNameserverInput {
  readonly hostname: string;
  readonly ipv4Address?: string;
}

export interface RenderAuthoritativeZoneFileInput {
  readonly zoneOrigin: string;
  readonly nsHostnames: readonly (string | ZoneNameserverInput)[];
  readonly records: readonly ZoneFailoverRecordInput[];
  readonly serial?: number;
  readonly defaultTtlSeconds?: number;
  readonly hostmasterEmail?: string;
}

const STRICT_CANONICAL_IPV4_PATTERN =
  /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;

function isCanonicalIpv4(ip: string): boolean {
  return STRICT_CANONICAL_IPV4_PATTERN.test(ip) && isIPv4(ip);
}

/**
 * Resolves the publicly routable Edge IPv4 address eligible for DNS A-record publication.
 * Rejects `nat-outbound` nodes, RFC 1918 private ranges, CGNAT (`100.64/10`), loopback,
 * link-local, and `nat-port-forwarded` nodes without an explicit publicly routable `publicIpv4`.
 */
export function resolvePublicEdgeIpv4(
  node: Pick<EdgeFailoverCandidateNode, "ipv4Address" | "networkExposure" | "publicIpv4">,
): string | null {
  if (node.networkExposure === "nat-outbound") {
    return null;
  }
  const explicitPublic = node.publicIpv4?.trim();
  if (explicitPublic) {
    return isPublicRoutableIpv4(explicitPublic) ? explicitPublic : null;
  }
  if (node.networkExposure === "nat-port-forwarded") {
    return null;
  }
  const ip = node.ipv4Address.trim();
  return isPublicRoutableIpv4(ip) ? ip : null;
}

function isHealthyEdgeCandidate(node: EdgeFailoverCandidateNode): boolean {
  if (node.status !== "ready" || node.enrollmentStatus !== "enrolled") {
    return false;
  }
  if (resolvePublicEdgeIpv4(node) === null) {
    return false;
  }
  if (node.transportMode === "remote-outbound" && node.tunnelConnected === false) {
    return false;
  }
  return true;
}

/**
 * Pure two-tier Edge DNS failover planner.
 * - `managed-multi-a`: emits all healthy Edge IPv4s (deduplicated, sorted deterministically) for cross-provider HA.
 * - `static-single-a`: emits at most 1 primary Edge IPv4 and discloses worker-only failover SLA honestly.
 */
export function evaluateEdgeFailoverPlan(input: EvaluateEdgeFailoverPlanInput): EdgeFailoverPlan {
  const totalEdgeCount = input.edgeNodes.length;
  const healthyNodes = input.edgeNodes
    .filter(isHealthyEdgeCandidate)
    .sort((a, b) => a.hostname.localeCompare(b.hostname) || a.id.localeCompare(b.id));

  const healthyEdgeCount = healthyNodes.length;
  const healthStatus: DnsFailoverHealthStatus =
    healthyEdgeCount === 0
      ? "down"
      : input.mode === "managed-multi-a"
        ? healthyEdgeCount >= 2
          ? "healthy"
          : "degraded"
        : healthyEdgeCount >= 2 || healthyEdgeCount === totalEdgeCount
          ? "healthy"
          : "degraded";

  if (input.mode === "static-single-a") {
    const primary = healthyNodes[0];
    const primaryIp = primary ? resolvePublicEdgeIpv4(primary) : null;
    const activeIps = primaryIp ? [primaryIp] : [];
    const distinctFaultDomains = primary?.faultDomainId ? 1 : 0;
    const slaNotice =
      healthyEdgeCount === 0
        ? "Edge ingress is down: no healthy Edge node is available. Worker failover (<5s) operates behind the Edge, while cross-provider Edge failover requires delegated DNS or ALIAS/CNAME Multi-A."
        : "Worker failover (<5s) operates behind the active Edge node. Cross-provider Edge failover is not automatic with static single-A DNS and requires delegated DNS or ALIAS/CNAME Multi-A.";

    return {
      activeIps,
      healthyEdgeCount,
      totalEdgeCount,
      distinctFaultDomains,
      healthStatus,
      slaLevel: "worker-failover-only",
      slaNotice,
    };
  }

  const activeIps = [
    ...new Set(
      healthyNodes
        .map((n) => resolvePublicEdgeIpv4(n))
        .filter((ip): ip is string => ip !== null),
    ),
  ].sort();
  const distinctFaultDomains = new Set(
    healthyNodes
      .map((n) => n.faultDomainId)
      .filter((fd): fd is string => fd !== null && fd.trim().length > 0),
  ).size;

  let slaNotice: string;
  if (healthyEdgeCount === 0) {
    slaNotice = "Edge ingress is down: no healthy Edge nodes are available for Multi-A DNS failover.";
  } else if (healthyEdgeCount === 1) {
    slaNotice = `Degraded Multi-A Edge DNS: only 1 healthy Edge node active (TTL ${String(input.ttlSeconds)}s); cross-provider Edge failover requires at least 2 healthy Edge nodes.`;
  } else if (distinctFaultDomains >= 2) {
    slaNotice = `Full cross-provider Edge HA active across ${String(distinctFaultDomains)} distinct fault domains (${String(healthyEdgeCount)} healthy Edge nodes, TTL ${String(input.ttlSeconds)}s).`;
  } else {
    slaNotice = `Multi-A Edge DNS active across ${String(healthyEdgeCount)} healthy Edge nodes (TTL ${String(input.ttlSeconds)}s); deploy Edge nodes in distinct fault domains for cross-provider isolation.`;
  }

  return {
    activeIps,
    healthyEdgeCount,
    totalEdgeCount,
    distinctFaultDomains,
    healthStatus,
    slaLevel: "full-cross-provider-ha",
    slaNotice,
  };
}

function normalizeDnsLabelName(raw: string, fieldName: string): string {
  const normalized = raw.trim().replace(/\.+$/, "").toLowerCase();
  if (!STRICT_RFC_HOSTNAME_REGEX.test(normalized)) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      `${fieldName} must be a valid RFC hostname.`,
    );
  }
  return normalized;
}

/**
 * Pure BIND / CoreDNS-compatible authoritative zone renderer with `SOA`, `NS`, optional NS glue `A`,
 * and health-checked `A` records at the configured per-record TTL.
 */
export function renderAuthoritativeZoneFile(input: RenderAuthoritativeZoneFileInput): string {
  const origin = normalizeDnsLabelName(input.zoneOrigin, "zoneOrigin");
  const originFqdn = `${origin}.`;
  const defaultTtl = input.defaultTtlSeconds ?? 30;
  if (!Number.isInteger(defaultTtl) || defaultTtl < 10 || defaultTtl > 3600) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      "defaultTtlSeconds must be an integer between 10 and 3600.",
    );
  }

  const normalizedNs: Array<{ readonly hostname: string; readonly ipv4Address?: string }> =
    input.nsHostnames.length > 0
      ? input.nsHostnames.map((ns) => {
          if (typeof ns === "string") {
            return { hostname: normalizeDnsLabelName(ns, "nsHostname") };
          }
          const ipv4 = ns.ipv4Address?.trim();
          if (ipv4 !== undefined && !isCanonicalIpv4(ipv4)) {
            throw new ControlPlaneError("VALIDATION_ERROR", "Nameserver ipv4Address must be valid IPv4.");
          }
          return {
            hostname: normalizeDnsLabelName(ns.hostname, "nsHostname"),
            ...(ipv4 !== undefined ? { ipv4Address: ipv4 } : {}),
          };
        })
      : [
          { hostname: `ns1.${origin}` },
          { hostname: `ns2.${origin}` },
        ];

  const primaryNsFqdn = `${normalizedNs[0]!.hostname}.`;
  const hostmasterFqdn = input.hostmasterEmail
    ? `${normalizeDnsLabelName(input.hostmasterEmail.replace("@", "."), "hostmasterEmail")}.`
    : `hostmaster.${originFqdn}`;
  const serial =
    input.serial !== undefined && Number.isInteger(input.serial) && input.serial > 0
      ? input.serial
      : Math.floor(Date.now() / 1000);

  const lines: string[] = [
    "; Authoritative Edge DNS Failover zone generated by Hosting Panel",
    `$ORIGIN ${originFqdn}`,
    `$TTL ${String(defaultTtl)}`,
    `@ ${String(defaultTtl)} IN SOA ${primaryNsFqdn} ${hostmasterFqdn} ${String(serial)} 300 60 604800 ${String(defaultTtl)}`,
  ];

  for (const ns of normalizedNs) {
    lines.push(`@ ${String(defaultTtl)} IN NS ${ns.hostname}.`);
  }

  for (const ns of normalizedNs) {
    if (ns.ipv4Address !== undefined) {
      lines.push(`${ns.hostname}. ${String(defaultTtl)} IN A ${ns.ipv4Address}`);
    }
  }

  const sortedRecords = [...input.records].sort((a, b) =>
    a.hostname.localeCompare(b.hostname),
  );
  for (const record of sortedRecords) {
    const fqdn = `${normalizeDnsLabelName(record.hostname, "record.hostname")}.`;
    const ttl = record.ttlSeconds;
    if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Record ttlSeconds must be an integer between 10 and 3600.",
      );
    }
    const ips = [...new Set(record.activeIps.map((ip) => ip.trim()))]
      .filter(isPublicRoutableIpv4)
      .sort();
    if (ips.length === 0) {
      lines.push(`; ${fqdn} has no healthy Edge IPv4 addresses`);
      continue;
    }
    for (const ip of ips) {
      lines.push(`${fqdn} ${String(ttl)} IN A ${ip}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function deriveClusterZoneOrigin(
  clusterSlug: string,
  records: readonly DnsFailoverRecord[],
): string {
  const hostnames = records
    .map((r) => r.hostname.trim().toLowerCase())
    .filter((h) => STRICT_RFC_HOSTNAME_REGEX.test(h));
  if (hostnames.length === 0) {
    const safeSlug = clusterSlug.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-") || "default";
    return `${safeSlug}.edge.internal`;
  }

  const labelLists = hostnames.map((h) => h.split(".").reverse());
  const minLen = Math.min(...labelLists.map((l) => l.length));
  const commonRev: string[] = [];
  for (let i = 0; i < minLen; i += 1) {
    const candidate = labelLists[0]![i]!;
    if (labelLists.every((l) => l[i] === candidate)) {
      commonRev.push(candidate);
    } else {
      break;
    }
  }
  if (commonRev.length >= 2) {
    return commonRev.reverse().join(".");
  }

  const firstParts = hostnames[0]!.split(".");
  if (firstParts.length > 2) {
    return firstParts.slice(1).join(".");
  }
  return hostnames[0]!;
}

function selectDistinctNameserverEdges(
  edgeNodes: readonly EdgeFailoverCandidateNode[],
): EdgeFailoverCandidateNode[] {
  const healthy = edgeNodes
    .filter(isHealthyEdgeCandidate)
    .sort((a, b) => a.hostname.localeCompare(b.hostname) || a.id.localeCompare(b.id));
  const pool =
    healthy.length > 0
      ? healthy
      : [...edgeNodes].sort((a, b) => a.hostname.localeCompare(b.hostname) || a.id.localeCompare(b.id));

  const picked: EdgeFailoverCandidateNode[] = [];
  const usedFaultDomains = new Set<string>();

  for (const node of pool) {
    if (picked.length >= 2) break;
    if (node.faultDomainId && !usedFaultDomains.has(node.faultDomainId)) {
      usedFaultDomains.add(node.faultDomainId);
      picked.push(node);
    }
  }
  for (const node of pool) {
    if (picked.length >= 2) break;
    if (!picked.some((p) => p.id === node.id)) {
      picked.push(node);
    }
  }
  return picked;
}

@Injectable()
export class EdgeDnsFailoverService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional()
    @Inject(DNS_RECORD_SYNC_PORT_TOKEN)
    private readonly dnsSyncPort?: DnsRecordSyncPort,
  ) {}

  public async listRecords(filter?: {
    readonly clusterId?: string;
    readonly organizationId?: string;
  }): Promise<DnsFailoverRecordDto[]> {
    const records = await listDnsFailoverRecords(this.dbClient.db, filter);
    if (records.length === 0) {
      return [];
    }

    const edgesByCluster = new Map<string, EdgeFailoverCandidateNode[]>();
    const clusterIds = [...new Set(records.map((r) => r.clusterId))];
    for (const cid of clusterIds) {
      const nodes = await listEdgeNodes(this.dbClient.db, cid);
      edgesByCluster.set(cid, this.#attachLiveConnectivity(nodes));
    }

    return records.map((record) =>
      this.#toDto(record, edgesByCluster.get(record.clusterId) ?? []),
    );
  }

  public async upsertRecord(
    rawInput: UpsertDnsFailoverRecordRequest,
  ): Promise<DnsFailoverRecordDto> {
    const input = UpsertDnsFailoverRecordRequestSchema.parse(rawInput);

    const [cluster] = await this.dbClient.db
      .select({ id: clusters.id })
      .from(clusters)
      .where(eq(clusters.id, input.clusterId))
      .limit(1);
    if (!cluster) {
      throw new ControlPlaneError("NOT_FOUND", `Cluster '${input.clusterId}' not found.`);
    }

    const [org] = await this.dbClient.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .limit(1);
    if (!org) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        `Organization '${input.organizationId}' not found.`,
      );
    }

    if (input.targetEdgeHostIds && input.targetEdgeHostIds.length > 0) {
      const clusterEdges = await listEdgeNodes(this.dbClient.db, input.clusterId);
      const validIds = new Set(clusterEdges.map((e) => e.id));
      for (const hostId of input.targetEdgeHostIds) {
        if (!validIds.has(hostId)) {
          throw new ControlPlaneError(
            "VALIDATION_ERROR",
            `Target host '${hostId}' is not an enrolled Edge node in cluster '${input.clusterId}'.`,
          );
        }
      }
    }

    const saved = await upsertDnsFailoverRecord(this.dbClient.db, {
      clusterId: input.clusterId,
      organizationId: input.organizationId,
      hostname: input.hostname,
      mode: input.mode,
      ttlSeconds: input.ttlSeconds,
      ...(input.targetEdgeHostIds !== undefined
        ? { targetEdgeHostIds: input.targetEdgeHostIds }
        : {}),
    });

    return this.syncRecord(saved.id);
  }

  public async syncRecord(recordId: string): Promise<DnsFailoverRecordDto> {
    const record = await findDnsFailoverRecordById(this.dbClient.db, recordId);
    if (!record) {
      throw new ControlPlaneError("NOT_FOUND", `DNS failover record '${recordId}' not found.`);
    }

    const clusterEdges = this.#attachLiveConnectivity(
      await listEdgeNodes(this.dbClient.db, record.clusterId),
    );
    const candidates = this.#selectTargets(record, clusterEdges);
    const plan = evaluateEdgeFailoverPlan({
      mode: record.mode,
      ttlSeconds: record.ttlSeconds,
      edgeNodes: candidates,
    });

    let activeIps: readonly string[] = plan.activeIps;
    let providerRecordIds: Record<string, string> = { ...record.providerRecordIds };
    let healthStatus: DnsFailoverHealthStatus = plan.healthStatus;
    let lastError: string | null = null;
    let lastSyncedAt: Date | null = new Date();

    if (plan.activeIps.length === 0) {
      // An empty plan would tell the provider to delete all existing A records.
      activeIps = record.activeIps;
      lastSyncedAt = record.lastSyncedAt;
      lastError = DNS_SYNC_SKIPPED_ALL_DOWN;
    } else if (this.dnsSyncPort) {
      try {
        const syncResult = await this.dnsSyncPort.syncARecords(
          record.hostname,
          plan.activeIps,
          record.ttlSeconds,
        );
        if (syncResult?.skipped === true) {
          // Keep existing providerRecordIds when the sync port intentionally skipped provider writes.
          providerRecordIds = { ...record.providerRecordIds };
        } else if (syncResult?.providerRecordIds) {
          providerRecordIds = { ...syncResult.providerRecordIds };
        }
      } catch (err) {
        const rawMessage =
          err instanceof Error ? err.message : "DNS provider record synchronization failed.";
        lastError = sanitizePublicErrorMessage(rawMessage).slice(0, 500) || "DNS sync failed";
        activeIps = [...record.activeIps];
        providerRecordIds = { ...record.providerRecordIds };
        healthStatus = record.healthStatus;
        lastSyncedAt = record.lastSyncedAt;
      }
    }

    const updated = await updateDnsFailoverSyncResult(this.dbClient.db, {
      id: record.id,
      activeIps,
      providerRecordIds,
      healthStatus,
      lastSyncedAt,
      lastError,
    });

    return this.#toDto(updated, clusterEdges, plan);
  }

  public async getAdapterStatus(): Promise<DnsSyncPortAdapterStatus> {
    if (!this.dnsSyncPort) {
      return {
        adapterMode: "unconfigured",
        provider: null,
        liveSyncReady: false,
      };
    }
    if (this.dnsSyncPort.getAdapterStatus) {
      return this.dnsSyncPort.getAdapterStatus();
    }
    return {
      adapterMode: "custom",
      provider: null,
      liveSyncReady: true,
    };
  }

  public async verifyRecordWithContext(recordId: string): Promise<{
    readonly result: EdgeDnsVerifyResultDto;
    readonly organizationId: string;
  }> {
    const record = await findDnsFailoverRecordById(this.dbClient.db, recordId);
    if (!record) {
      throw new ControlPlaneError("NOT_FOUND", `DNS failover record '${recordId}' not found.`);
    }

    const clusterEdges = this.#attachLiveConnectivity(
      await listEdgeNodes(this.dbClient.db, record.clusterId),
    );
    const candidates = this.#selectTargets(record, clusterEdges);
    const plan = evaluateEdgeFailoverPlan({
      mode: record.mode,
      ttlSeconds: record.ttlSeconds,
      edgeNodes: candidates,
    });

    if (!this.dnsSyncPort) {
      const result = EdgeDnsVerifyResultDtoSchema.parse({
        recordId: record.id,
        hostname: record.hostname,
        adapterMode: "unconfigured",
        status: "unconfigured",
        provider: null,
        verified: false,
        inSync: false,
        zoneName: null,
        ttlSeconds: record.ttlSeconds,
        plannedActiveIps: plan.activeIps,
        remoteIps: [],
        diff: {
          toCreate: [...plan.activeIps],
          toUpdate: [],
          toDelete: [],
          unchanged: [],
        },
        error: null,
      });
      return { result, organizationId: record.organizationId };
    }

    if (this.dnsSyncPort.verifyARecords) {
      const portResult = await this.dnsSyncPort.verifyARecords(
        record.hostname,
        plan.activeIps,
        record.ttlSeconds,
      );
      const result = EdgeDnsVerifyResultDtoSchema.parse({
        recordId: record.id,
        hostname: record.hostname,
        ttlSeconds: record.ttlSeconds,
        plannedActiveIps: plan.activeIps,
        ...portResult,
      });
      return { result, organizationId: record.organizationId };
    }

    const plannedSet = new Set(plan.activeIps);
    const remoteIps = [...new Set(record.activeIps)].sort();
    const remoteSet = new Set(remoteIps);
    const toCreate = plan.activeIps.filter((ip) => !remoteSet.has(ip));
    const toDelete = remoteIps.filter((ip) => !plannedSet.has(ip));
    const unchanged = plan.activeIps.filter((ip) => remoteSet.has(ip));
    const inSync = toCreate.length === 0 && toDelete.length === 0;

    const result = EdgeDnsVerifyResultDtoSchema.parse({
      recordId: record.id,
      hostname: record.hostname,
      adapterMode: "custom",
      status: "custom",
      provider: null,
      verified: true,
      inSync,
      zoneName: null,
      ttlSeconds: record.ttlSeconds,
      plannedActiveIps: plan.activeIps,
      remoteIps,
      diff: {
        toCreate,
        toUpdate: [],
        toDelete,
        unchanged,
      },
      error: null,
    });
    return { result, organizationId: record.organizationId };
  }

  public async verifyRecord(recordId: string): Promise<EdgeDnsVerifyResultDto> {
    return (await this.verifyRecordWithContext(recordId)).result;
  }

  public async evaluateClusterRecords(
    clusterId: string,
  ): Promise<Array<{ readonly record: DnsFailoverRecord; readonly plan: EdgeFailoverPlan }>> {
    const records = await listDnsFailoverRecords(this.dbClient.db, { clusterId });
    if (records.length === 0) {
      return [];
    }
    const clusterEdges = this.#attachLiveConnectivity(
      await listEdgeNodes(this.dbClient.db, clusterId),
    );
    return records.map((record) => ({
      record,
      plan: evaluateEdgeFailoverPlan({
        mode: record.mode,
        ttlSeconds: record.ttlSeconds,
        edgeNodes: this.#selectTargets(record, clusterEdges),
      }),
    }));
  }

  public async deleteRecord(recordId: string): Promise<DnsFailoverRecord> {
    const existing = await findDnsFailoverRecordById(this.dbClient.db, recordId);
    if (!existing) {
      throw new ControlPlaneError("NOT_FOUND", `DNS failover record '${recordId}' not found.`);
    }

    if (this.dnsSyncPort) {
      await this.dnsSyncPort
        .syncARecords(existing.hostname, [], existing.ttlSeconds)
        .catch(() => undefined);
    }

    await deleteDnsFailoverRecord(this.dbClient.db, recordId);
    return existing;
  }

  public async renderClusterZone(
    clusterId: string,
  ): Promise<{ readonly clusterId: string; readonly zoneText: string }> {
    const [cluster] = await this.dbClient.db
      .select({ id: clusters.id, slug: clusters.slug })
      .from(clusters)
      .where(eq(clusters.id, clusterId))
      .limit(1);
    if (!cluster) {
      throw new ControlPlaneError("NOT_FOUND", `Cluster '${clusterId}' not found.`);
    }

    const records = await listDnsFailoverRecords(this.dbClient.db, { clusterId });
    const edgeNodes = this.#attachLiveConnectivity(
      await listEdgeNodes(this.dbClient.db, clusterId),
    );
    const zoneOrigin = deriveClusterZoneOrigin(cluster.slug, records);
    const normalizedOrigin = normalizeDnsLabelName(zoneOrigin, "zoneOrigin");
    const inZoneRecords = records.filter((r) => {
      const host = r.hostname.trim().replace(/\.+$/, "").toLowerCase();
      return host === normalizedOrigin || host.endsWith(`.${normalizedOrigin}`);
    });
    const nsEdges = selectDistinctNameserverEdges(edgeNodes);

    const nsHostnames: ZoneNameserverInput[] =
      nsEdges.length >= 2
        ? nsEdges.map((edge, idx) => {
            const glueIp = resolvePublicEdgeIpv4(edge);
            return {
              hostname: `ns${String(idx + 1)}.${zoneOrigin}`,
              ...(glueIp !== null ? { ipv4Address: glueIp } : {}),
            };
          })
        : nsEdges.length === 1
          ? [
              (() => {
                const glueIp = resolvePublicEdgeIpv4(nsEdges[0]!);
                return {
                  hostname: `ns1.${zoneOrigin}`,
                  ...(glueIp !== null ? { ipv4Address: glueIp } : {}),
                };
              })(),
              { hostname: `ns2.${zoneOrigin}` },
            ]
          : [
              { hostname: `ns1.${zoneOrigin}` },
              { hostname: `ns2.${zoneOrigin}` },
            ];

    const zoneText = renderAuthoritativeZoneFile({
      zoneOrigin,
      nsHostnames,
      records: inZoneRecords.map((r) => ({
        hostname: r.hostname,
        ttlSeconds: r.ttlSeconds,
        activeIps: r.activeIps,
      })),
    });

    return { clusterId, zoneText };
  }

  #attachLiveConnectivity(nodes: readonly EdgeNodeRecord[]): EdgeFailoverCandidateNode[] {
    return nodes.map((node) => ({
      id: node.id,
      hostname: node.hostname,
      ipv4Address: node.ipv4Address,
      networkExposure: node.networkExposure,
      privateIpv4: node.privateIpv4,
      publicIpv4: node.publicIpv4,
      status: node.status,
      enrollmentStatus: node.enrollmentStatus,
      transportMode: node.transportMode,
      faultDomainId: node.faultDomainId,
      tunnelConnected:
        node.transportMode === "remote-outbound"
          ? (this.nodeRouter?.isTunnelConnected(node.id, "docker-executor") ?? false)
          : true,
    }));
  }

  #selectTargets(
    record: DnsFailoverRecord,
    clusterEdges: readonly EdgeFailoverCandidateNode[],
  ): EdgeFailoverCandidateNode[] {
    if (record.targetEdgeHostIds.length === 0) {
      return [...clusterEdges];
    }
    const targetSet = new Set(record.targetEdgeHostIds);
    return clusterEdges.filter((edge) => targetSet.has(edge.id));
  }

  #toDto(
    record: DnsFailoverRecord,
    clusterEdges: readonly EdgeFailoverCandidateNode[],
    computedPlan?: EdgeFailoverPlan,
  ): DnsFailoverRecordDto {
    const candidates = this.#selectTargets(record, clusterEdges);
    const plan =
      computedPlan ??
      evaluateEdgeFailoverPlan({
        mode: record.mode,
        ttlSeconds: record.ttlSeconds,
        edgeNodes: candidates,
      });

    const activeIpSet = new Set(record.activeIps);
    const activeNodes =
      record.lastSyncedAt !== null
        ? candidates.filter((node) => {
            const publicIp = resolvePublicEdgeIpv4(node);
            return publicIp !== null && activeIpSet.has(publicIp);
          })
        : candidates.filter(isHealthyEdgeCandidate);
    const distinctFaultDomains =
      record.lastSyncedAt !== null
        ? new Set(
            activeNodes
              .map((n) => n.faultDomainId)
              .filter((fd): fd is string => fd !== null && fd.trim().length > 0),
          ).size
        : plan.distinctFaultDomains;
    const healthyEdgeCount =
      record.lastSyncedAt !== null ? activeNodes.length : plan.healthyEdgeCount;

    return DnsFailoverRecordDtoSchema.parse({
      id: record.id,
      clusterId: record.clusterId,
      organizationId: record.organizationId,
      hostname: record.hostname,
      mode: record.mode,
      ttlSeconds: record.ttlSeconds,
      targetEdgeHostIds: [...record.targetEdgeHostIds],
      activeIps: [...record.activeIps],
      healthStatus: record.healthStatus,
      healthyEdgeCount,
      distinctFaultDomains,
      slaLevel: plan.slaLevel,
      slaNotice: plan.slaNotice,
      lastSyncedAt: record.lastSyncedAt ? record.lastSyncedAt.toISOString() : null,
      lastError: record.lastError,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    });
  }
}
