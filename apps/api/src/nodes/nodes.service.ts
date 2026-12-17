import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  CompleteNodeEnrollmentResponseSchema,
  ClusterDtoSchema,
  FaultDomainDtoSchema,
  NodeEnrollmentCreatedDtoSchema,
  NodeEnrollmentDtoSchema,
  type ClusterDto,
  type CompleteNodeEnrollmentRequest,
  type CompleteNodeEnrollmentResponse,
  type CreateClusterRequest,
  type CreateFaultDomainRequest,
  type CreateNodeEnrollmentRequest,
  type FaultDomainDto,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
  type VerifiedIpcContext,
} from "@hosting-panel/contracts";
import {
  appendAuditEvent,
  asc,
  consumeNodeEnrollmentTransactional,
  createCluster,
  createFaultDomain,
  createNodeEnrollment,
  eq,
  hosts,
  isAuthRateLimited,
  listClusters,
  listFaultDomains,
  listNodeEnrollments,
  recordAuthRateLimitHit,
  revokeNodeEnrollment,
  type ClusterRecord,
  type DatabaseClient,
  type FaultDomainRecord,
  type NodeEnrollmentRecord,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import {
  ControlPlaneError,
  extractClientIp,
} from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { NodeTunnelHubService } from "./node-tunnel-hub.service.js";

const ENROLL_RATE_LIMIT_WINDOW_MS = 60_000;
const ENROLL_RATE_LIMIT_MAX_FAILURES = 20;
const ENROLL_RATE_LIMIT_LOCK_MS = 60_000;

function mapClusterDto(row: ClusterRecord): ClusterDto {
  return ClusterDtoSchema.parse({
    id: row.id,
    name: row.name,
    slug: row.slug,
    wireguardCidr: row.wireguardCidr,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function mapFaultDomainDto(row: FaultDomainRecord): FaultDomainDto {
  return FaultDomainDtoSchema.parse({
    id: row.id,
    clusterId: row.clusterId,
    name: row.name,
    slug: row.slug,
    providerLabel: row.providerLabel,
    createdAt: row.createdAt.toISOString(),
  });
}

function mapEnrollmentDto(row: NodeEnrollmentRecord): NodeEnrollmentDto {
  return NodeEnrollmentDtoSchema.parse({
    id: row.id,
    clusterId: row.clusterId,
    faultDomainId: row.faultDomainId,
    label: row.label,
    intendedRoles: [...row.intendedRoles],
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    consumedHostId: row.consumedHostId,
    createdAt: row.createdAt.toISOString(),
    consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
  });
}

function enrollIpBucketKey(ip: string | null): string {
  const normalized = ip?.trim() || "unknown";
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return `enroll:ip:${digest}`;
}

@Injectable()
export class NodesService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
  ) {}

  public async listClusters(): Promise<ClusterDto[]> {
    const rows = await listClusters(this.dbClient.db);
    return rows.map(mapClusterDto);
  }

  public async createCluster(input: CreateClusterRequest): Promise<ClusterDto> {
    const created = await createCluster(this.dbClient.db, {
      name: input.name,
      slug: input.slug,
      ...(input.wireguardCidr !== undefined ? { wireguardCidr: input.wireguardCidr } : {}),
    });
    return mapClusterDto(created);
  }

  public async listFaultDomains(clusterId?: string): Promise<FaultDomainDto[]> {
    const rows = await listFaultDomains(this.dbClient.db, clusterId);
    return rows.map(mapFaultDomainDto);
  }

  public async createFaultDomain(input: CreateFaultDomainRequest): Promise<FaultDomainDto> {
    const created = await createFaultDomain(this.dbClient.db, {
      clusterId: input.clusterId,
      name: input.name,
      slug: input.slug,
      providerLabel: input.providerLabel,
    });
    return mapFaultDomainDto(created);
  }

  public async listEnrollments(clusterId?: string): Promise<NodeEnrollmentDto[]> {
    const rows = await listNodeEnrollments(this.dbClient.db, clusterId);
    return rows.map(mapEnrollmentDto);
  }

  public async createEnrollment(
    input: CreateNodeEnrollmentRequest,
    createdByUserId: string,
  ): Promise<NodeEnrollmentCreatedDto> {
    const created = await createNodeEnrollment(this.dbClient.db, {
      clusterId: input.clusterId,
      faultDomainId: input.faultDomainId,
      label: input.label,
      intendedRoles: input.intendedRoles,
      ttlMinutes: input.ttlMinutes,
      createdByUserId,
    });

    return NodeEnrollmentCreatedDtoSchema.parse({
      enrollment: mapEnrollmentDto(created.enrollment),
      enrollmentToken: created.enrollmentToken,
    });
  }

  public async revokeEnrollment(enrollmentId: string): Promise<NodeEnrollmentDto> {
    const revoked = await revokeNodeEnrollment(this.dbClient.db, enrollmentId);
    return mapEnrollmentDto(revoked);
  }

  public async assertEnrollmentNotRateLimited(
    req: FastifyRequest,
  ): Promise<{ readonly clientIp: string | null; readonly bucketKey: string }> {
    const clientIp = extractClientIp(req);
    const bucketKey = enrollIpBucketKey(clientIp);
    const limited = await isAuthRateLimited(this.dbClient.db, bucketKey);
    if (limited) {
      throw new ControlPlaneError(
        "RATE_LIMITED",
        "Too many failed node enrollment attempts. Try again later.",
        { retryable: true, retryAfterMs: ENROLL_RATE_LIMIT_LOCK_MS },
      );
    }
    return { clientIp, bucketKey };
  }

  public async recordEnrollmentRateLimitHit(req: FastifyRequest): Promise<void> {
    const bucketKey = enrollIpBucketKey(extractClientIp(req));
    await recordAuthRateLimitHit(this.dbClient.db, {
      bucketKey,
      windowMs: ENROLL_RATE_LIMIT_WINDOW_MS,
      maxHits: ENROLL_RATE_LIMIT_MAX_FAILURES - 1,
      lockMs: ENROLL_RATE_LIMIT_LOCK_MS,
    }).catch(() => undefined);
  }

  public async completeEnrollment(
    input: CompleteNodeEnrollmentRequest,
    req: FastifyRequest,
  ): Promise<CompleteNodeEnrollmentResponse> {
    const { clientIp, bucketKey } = await this.assertEnrollmentNotRateLimited(req);

    let result: Awaited<ReturnType<typeof consumeNodeEnrollmentTransactional>>;
    try {
      result = await consumeNodeEnrollmentTransactional(this.dbClient.db, {
        token: input.token,
        hostname: input.hostname,
        ipv4Address: input.ipv4Address,
        ipv6Address: input.ipv6Address ?? null,
        wireguardPublicKey: input.wireguardPublicKey,
        ipcEd25519PublicKey: input.ipcEd25519PublicKey,
        totalCpuMilli: input.totalCpuMilli,
        totalMemoryBytes: input.totalMemoryBytes,
        totalStorageBytes: input.totalStorageBytes,
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "NODE_ENROLLMENT_INVALID" || code === "NODE_ENROLLMENT_EXPIRED") {
        await recordAuthRateLimitHit(this.dbClient.db, {
          bucketKey,
          windowMs: ENROLL_RATE_LIMIT_WINDOW_MS,
          maxHits: ENROLL_RATE_LIMIT_MAX_FAILURES - 1,
          lockMs: ENROLL_RATE_LIMIT_LOCK_MS,
        }).catch(() => undefined);
      }
      throw err;
    }

    await appendAuditEvent(this.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: null,
      action: "node.enrollment.complete",
      targetType: "host",
      targetId: result.host.id,
      ipAddress: clientIp,
      details: {
        outcome: "succeeded",
        enrollmentId: result.enrollment.id,
        clusterId: result.cluster.id,
        faultDomainId: result.faultDomain.id,
        wireguardIp: result.host.wireguardIp,
        nodeRoles: result.host.nodeRoles,
      },
    });

    const identity = this.tunnelHub.getControlPlaneIdentity();
    let controlPlaneWireguardEndpoint: string | null = null;
    if (identity.wireguardPublicKey) {
      const [cpHost] = await this.dbClient.db
        .select({ ipv4Address: hosts.ipv4Address })
        .from(hosts)
        .where(eq(hosts.transportMode, "local-uds"))
        .orderBy(asc(hosts.createdAt))
        .limit(1);
      if (cpHost?.ipv4Address) {
        controlPlaneWireguardEndpoint = `${cpHost.ipv4Address}:51820`;
      }
    }

    return CompleteNodeEnrollmentResponseSchema.parse({
      nodeId: result.host.id,
      clusterId: result.cluster.id,
      faultDomainId: result.faultDomain.id,
      nodeRoles: result.host.nodeRoles,
      wireguardIp: result.host.wireguardIp!,
      wireguardCidr: result.cluster.wireguardCidr,
      controlPlaneWireguardPublicKey: identity.wireguardPublicKey,
      controlPlaneWireguardEndpoint,
      controlPlaneEd25519PublicKey: identity.publicKeyPem,
      controlPlaneKeyId: identity.keyId,
    });
  }

  public async authenticateNodeTunnelRequest(
    nodeId: string,
    req: FastifyRequest,
    rawBody?: string | Buffer | Uint8Array | null,
  ): Promise<VerifiedIpcContext> {
    const [host] = await this.dbClient.db
      .select({
        id: hosts.id,
        transportMode: hosts.transportMode,
        enrollmentStatus: hosts.enrollmentStatus,
        ipcEd25519PublicKey: hosts.ipcEd25519PublicKey,
      })
      .from(hosts)
      .where(eq(hosts.id, nodeId))
      .limit(1);

    if (
      !host ||
      host.transportMode !== "remote-outbound" ||
      host.enrollmentStatus !== "enrolled" ||
      !host.ipcEd25519PublicKey
    ) {
      throw new ControlPlaneError(
        "UNAUTHENTICATED",
        "Invalid or unauthorized worker node tunnel credentials.",
      );
    }

    const pathWithQuery = req.raw.url ?? req.url;
    const verified = this.tunnelHub.verifyNodeRequest({
      hostId: nodeId,
      publicKeyPem: host.ipcEd25519PublicKey,
      method: req.method,
      pathWithQuery,
      headers: req.headers,
      body: rawBody ?? null,
    });

    await this.dbClient.db
      .update(hosts)
      .set({ lastHeartbeatAt: new Date() })
      .where(eq(hosts.id, nodeId))
      .catch(() => undefined);

    return verified;
  }
}
