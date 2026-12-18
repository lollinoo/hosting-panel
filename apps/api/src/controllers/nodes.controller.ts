import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { RouteConfig } from "@nestjs/platform-fastify";
import {
  CompleteNodeEnrollmentRequestSchema,
  CreateClusterRequestSchema,
  CreateFaultDomainRequestSchema,
  CreateNodeEnrollmentRequestSchema,
  NodeSshPreflightRequestSchema,
  NodeTunnelComponentSchema,
  NodeTunnelRpcResponseFrameSchema,
  StartNodeSshProvisioningRequestSchema,
  UpdateClusterRequestSchema,
  UpdateFaultDomainRequestSchema,
  type ClusterDto,
  type CompleteNodeEnrollmentRequest,
  type CompleteNodeEnrollmentResponse,
  type ControlPlaneBootstrapInfoDto,
  type FaultDomainDto,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
  type NodeProvisioningJobDto,
  type NodeSshPreflightResultDto,
  type ReadMeta,
} from "@hosting-panel/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import {
  paginateItems,
  parsePaginationQuery,
  resolveRequestId,
} from "../common/control-plane.error.js";
import { raiseDeferredBodyError } from "../common/deferred-body-error.js";
import { getRawJsonBody } from "../common/raw-body.js";
import { ControlPlaneBootstrapService } from "../nodes/control-plane-bootstrap.service.js";
import { NodeProvisioningService } from "../nodes/node-provisioning.service.js";
import { NodeTunnelHubService } from "../nodes/node-tunnel-hub.service.js";
import { NodesService } from "../nodes/nodes.service.js";

@Controller("v1")
export class NodesController {
  public constructor(
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(NodesService) private readonly nodesService: NodesService,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
    @Inject(ControlPlaneBootstrapService)
    private readonly bootstrapService: ControlPlaneBootstrapService,
    @Inject(NodeProvisioningService)
    private readonly provisioningService: NodeProvisioningService,
  ) {}

  @Get("clusters")
  public async listClusters(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{
    data: ClusterDto[];
    meta: ReadMeta;
    page: { nextCursor: string | null; hasMore: boolean };
  }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "cluster",
    );

    const pagination = parsePaginationQuery(rawQuery);
    const items = await this.nodesService.listClusters();
    const paginated = paginateItems(items, pagination);

    return {
      data: paginated.data,
      meta: {
        total: items.length,
        cursor: pagination.cursor ?? null,
        requestId: resolveRequestId(req),
        timestamp: new Date().toISOString(),
      },
      page: paginated.page,
    };
  }

  @Post("clusters")
  @HttpCode(HttpStatus.CREATED)
  public async createCluster(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: ClusterDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "cluster",
    );

    const body = CreateClusterRequestSchema.parse(rawBody ?? {});
    const created = await this.nodesService.createCluster(body);

    await this.authzService.recordAudit(auth, req, {
      action: "cluster.create",
      targetType: "cluster",
      targetId: created.id,
      details: {
        slug: created.slug,
        region: created.region,
        wireguardCidr: created.wireguardCidr,
        wireguardListenPort: created.wireguardListenPort,
        wireguardMtu: created.wireguardMtu,
      },
    });

    return { data: created };
  }

  @Patch("clusters/:clusterId")
  public async updateCluster(
    @Req() req: FastifyRequest,
    @Param("clusterId") clusterId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: ClusterDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "cluster",
      clusterId,
    );

    const body = UpdateClusterRequestSchema.parse(rawBody ?? {});
    const updated = await this.nodesService.updateCluster(clusterId, body);

    await this.authzService.recordAudit(auth, req, {
      action: "cluster.update",
      targetType: "cluster",
      targetId: updated.id,
      details: {
        slug: updated.slug,
        name: updated.name,
        region: updated.region,
        wireguardCidr: updated.wireguardCidr,
        wireguardListenPort: updated.wireguardListenPort,
        wireguardMtu: updated.wireguardMtu,
        defaultNodePoolId: updated.defaultNodePoolId,
      },
    });

    return { data: updated };
  }

  @Delete("clusters/:clusterId")
  @HttpCode(HttpStatus.OK)
  public async deleteCluster(
    @Req() req: FastifyRequest,
    @Param("clusterId") clusterId: string,
  ): Promise<{ data: ClusterDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "cluster",
      clusterId,
    );

    const deleted = await this.nodesService.deleteCluster(clusterId);

    await this.authzService.recordAudit(auth, req, {
      action: "cluster.delete",
      targetType: "cluster",
      targetId: deleted.id,
      details: {
        slug: deleted.slug,
        name: deleted.name,
      },
    });

    return { data: deleted };
  }

  @Get("fault-domains")
  public async listFaultDomains(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{
    data: FaultDomainDto[];
    meta: ReadMeta;
    page: { nextCursor: string | null; hasMore: boolean };
  }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "fault_domain",
    );

    const pagination = parsePaginationQuery(rawQuery);
    const rawClusterId = rawQuery?.["clusterId"];
    const clusterId =
      typeof rawClusterId === "string" && rawClusterId.trim().length > 0
        ? rawClusterId.trim()
        : undefined;

    const items = await this.nodesService.listFaultDomains(clusterId);
    const paginated = paginateItems(items, pagination);

    return {
      data: paginated.data,
      meta: {
        total: items.length,
        cursor: pagination.cursor ?? null,
        requestId: resolveRequestId(req),
        timestamp: new Date().toISOString(),
      },
      page: paginated.page,
    };
  }

  @Post("fault-domains")
  @HttpCode(HttpStatus.CREATED)
  public async createFaultDomain(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: FaultDomainDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "fault_domain",
    );

    const body = CreateFaultDomainRequestSchema.parse(rawBody ?? {});
    const created = await this.nodesService.createFaultDomain(body);

    await this.authzService.recordAudit(auth, req, {
      action: "fault_domain.create",
      targetType: "fault_domain",
      targetId: created.id,
      details: {
        clusterId: created.clusterId,
        slug: created.slug,
        providerLabel: created.providerLabel,
      },
    });

    return { data: created };
  }

  @Patch("fault-domains/:faultDomainId")
  public async updateFaultDomain(
    @Req() req: FastifyRequest,
    @Param("faultDomainId") faultDomainId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: FaultDomainDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "fault_domain",
      faultDomainId,
    );

    const body = UpdateFaultDomainRequestSchema.parse(rawBody ?? {});
    const updated = await this.nodesService.updateFaultDomain(faultDomainId, body);

    await this.authzService.recordAudit(auth, req, {
      action: "fault_domain.update",
      targetType: "fault_domain",
      targetId: updated.id,
      details: {
        clusterId: updated.clusterId,
        slug: updated.slug,
        name: updated.name,
        providerLabel: updated.providerLabel,
      },
    });

    return { data: updated };
  }

  @Delete("fault-domains/:faultDomainId")
  @HttpCode(HttpStatus.OK)
  public async deleteFaultDomain(
    @Req() req: FastifyRequest,
    @Param("faultDomainId") faultDomainId: string,
  ): Promise<{ data: FaultDomainDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "fault_domain",
      faultDomainId,
    );

    const deleted = await this.nodesService.deleteFaultDomain(faultDomainId);

    await this.authzService.recordAudit(auth, req, {
      action: "fault_domain.delete",
      targetType: "fault_domain",
      targetId: deleted.id,
      details: {
        clusterId: deleted.clusterId,
        slug: deleted.slug,
        name: deleted.name,
      },
    });

    return { data: deleted };
  }

  @Get("nodes/enrollments")
  public async listEnrollments(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{
    data: NodeEnrollmentDto[];
    meta: ReadMeta;
    page: { nextCursor: string | null; hasMore: boolean };
  }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
    );

    const pagination = parsePaginationQuery(rawQuery);
    const rawClusterId = rawQuery?.["clusterId"];
    const clusterId =
      typeof rawClusterId === "string" && rawClusterId.trim().length > 0
        ? rawClusterId.trim()
        : undefined;

    const items = await this.nodesService.listEnrollments(clusterId);
    const paginated = paginateItems(items, pagination);

    return {
      data: paginated.data,
      meta: {
        total: items.length,
        cursor: pagination.cursor ?? null,
        requestId: resolveRequestId(req),
        timestamp: new Date().toISOString(),
      },
      page: paginated.page,
    };
  }

  @Post("nodes/enrollments")
  @HttpCode(HttpStatus.CREATED)
  public async createEnrollment(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: NodeEnrollmentCreatedDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
    );

    const body = CreateNodeEnrollmentRequestSchema.parse(rawBody ?? {});
    const created = await this.nodesService.createEnrollment(body, auth.user.id);

    await this.authzService.recordAudit(auth, req, {
      action: "node.enrollment.create",
      targetType: "node_enrollment",
      targetId: created.enrollment.id,
      details: {
        clusterId: created.enrollment.clusterId,
        faultDomainId: created.enrollment.faultDomainId,
        label: created.enrollment.label,
        intendedRoles: created.enrollment.intendedRoles,
        expiresAt: created.enrollment.expiresAt,
      },
    });

    return { data: created };
  }

  @Delete("nodes/enrollments/:enrollmentId")
  @HttpCode(HttpStatus.OK)
  public async revokeEnrollment(
    @Req() req: FastifyRequest,
    @Param("enrollmentId") enrollmentId: string,
  ): Promise<{ data: NodeEnrollmentDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
      enrollmentId,
    );

    const revoked = await this.nodesService.revokeEnrollment(enrollmentId);

    await this.authzService.recordAudit(auth, req, {
      action: "node.enrollment.revoke",
      targetType: "node_enrollment",
      targetId: revoked.id,
      details: {
        clusterId: revoked.clusterId,
        faultDomainId: revoked.faultDomainId,
        status: revoked.status,
      },
    });

    return { data: revoked };
  }

  @Post("nodes/enroll")
  @HttpCode(HttpStatus.CREATED)
  public async completeEnrollment(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: CompleteNodeEnrollmentResponse }> {
    await this.nodesService.assertEnrollmentNotRateLimited(req);
    let body: CompleteNodeEnrollmentRequest;
    try {
      raiseDeferredBodyError(req);
      body = CompleteNodeEnrollmentRequestSchema.parse(rawBody ?? {});
    } catch (err) {
      await this.nodesService.recordEnrollmentRateLimitHit(req);
      throw err;
    }
    const result = await this.nodesService.completeEnrollment(body, req);
    return { data: result };
  }

  @Get("internal/node-tunnel/:nodeId/stream")
  public async openNodeTunnelStream(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param("nodeId") nodeId: string,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<void> {
    await this.nodesService.authenticateNodeTunnelRequest(nodeId, req, null);
    const component = NodeTunnelComponentSchema.parse(rawQuery?.["component"]);
    const requestId = resolveRequestId(req);

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Request-ID": requestId,
    });
    reply.raw.flushHeaders?.();

    const unregister = this.tunnelHub.registerStream(
      nodeId,
      component,
      (chunk) => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(chunk);
        }
      },
      () => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      },
    );

    req.raw.on("close", unregister);
    req.raw.on("error", unregister);
  }

  @Post("internal/node-tunnel/:nodeId/reply/:requestId")
  @RouteConfig({ bodyLimit: 2 * 1024 * 1024 })
  @HttpCode(HttpStatus.NO_CONTENT)
  public async postNodeTunnelReply(
    @Req() req: FastifyRequest,
    @Param("nodeId") nodeId: string,
    @Param("requestId") requestId: string,
    @Body() rawBody: unknown,
  ): Promise<void> {
    const rawBodyText =
      getRawJsonBody(req) ?? (rawBody !== undefined ? JSON.stringify(rawBody) : "");
    await this.nodesService.authenticateNodeTunnelRequest(nodeId, req, rawBodyText);
    raiseDeferredBodyError(req);

    const frame = NodeTunnelRpcResponseFrameSchema.parse(rawBody ?? {});
    this.tunnelHub.handleReply(nodeId, requestId, frame);
  }

  /**
   * Public read-only worker bootstrap script (always aligned with this Control Plane's release).
   * Contains zero secrets and is exposed on the path-scoped Traefik node router (ADR-0054).
   */
  @Get("nodes/bootstrap-script")
  public async getBootstrapWorkerScript(@Res() reply: FastifyReply): Promise<void> {
    const script = await this.bootstrapService.readBootstrapWorkerScript();
    reply
      .header("Content-Type", "text/x-shellscript; charset=utf-8")
      .header("Cache-Control", "no-store")
      .header("X-Content-Type-Options", "nosniff")
      .send(script);
  }

  @Get("nodes/bootstrap-info")
  public async getBootstrapInfo(
    @Req() req: FastifyRequest,
  ): Promise<{ data: ControlPlaneBootstrapInfoDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
    );

    const forwardedProto =
      typeof req.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"].split(",")[0]?.trim()
        : undefined;
    const forwardedHost =
      typeof req.headers["x-forwarded-host"] === "string"
        ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
        : typeof req.headers.host === "string"
          ? req.headers.host.trim()
          : undefined;
    const fallbackOrigin =
      forwardedHost && forwardedHost.length > 0
        ? `${forwardedProto === "http" ? "http" : "https"}://${forwardedHost}`
        : undefined;

    const info = await this.bootstrapService.getBootstrapInfo(fallbackOrigin);
    return { data: info };
  }

  @Post("nodes/provisioning/preflight")
  @HttpCode(HttpStatus.OK)
  public async preflightNodeSsh(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: NodeSshPreflightResultDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
    );

    const body = NodeSshPreflightRequestSchema.parse(rawBody ?? {});
    const result = await this.provisioningService.runSshPreflight(body);

    await this.authzService.recordAudit(auth, req, {
      action: "node.provisioning.preflight",
      targetType: "node_enrollment",
      targetId: result.host,
      details: {
        host: result.host,
        port: result.port,
        hostKeyAlgorithm: result.hostKeyAlgorithm,
        hostKeyFingerprintSha256: result.hostKeyFingerprintSha256,
        osSupported: result.osSupported,
      },
    });

    return { data: result };
  }

  @Post("nodes/provisioning/jobs")
  @HttpCode(HttpStatus.ACCEPTED)
  public async startNodeSshProvisioning(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: NodeProvisioningJobDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
    );

    const body = StartNodeSshProvisioningRequestSchema.parse(rawBody ?? {});
    const forwardedProto =
      typeof req.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"].split(",")[0]?.trim()
        : undefined;
    const forwardedHost =
      typeof req.headers["x-forwarded-host"] === "string"
        ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
        : undefined;
    const fallbackOrigin =
      forwardedHost && forwardedHost.length > 0
        ? `${forwardedProto === "http" ? "http" : "https"}://${forwardedHost}`
        : undefined;

    const job = await this.provisioningService.startSshProvisioningJob(
      body,
      auth.user.id,
      fallbackOrigin,
    );

    await this.authzService.recordAudit(auth, req, {
      action: "node.provisioning.start",
      targetType: "node_enrollment",
      targetId: job.enrollmentId,
      details: {
        jobId: job.jobId,
        clusterId: job.clusterId,
        faultDomainId: job.faultDomainId,
        label: job.label,
        intendedRoles: job.intendedRoles,
        targetHost: job.targetHost,
        targetPort: job.targetPort,
        hostKeyFingerprintSha256: job.hostKeyFingerprintSha256,
      },
    });

    return { data: job };
  }

  @Get("nodes/provisioning/jobs")
  public async listNodeProvisioningJobs(
    @Req() req: FastifyRequest,
  ): Promise<{ data: NodeProvisioningJobDto[] }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
    );

    return { data: this.provisioningService.listJobs() };
  }

  @Get("nodes/provisioning/jobs/:jobId")
  public async getNodeProvisioningJob(
    @Req() req: FastifyRequest,
    @Param("jobId") jobId: string,
  ): Promise<{ data: NodeProvisioningJobDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
      jobId,
    );

    return { data: this.provisioningService.getJob(jobId) };
  }

  @Get("nodes/provisioning/jobs/:jobId/events")
  public async streamNodeProvisioningJobEvents(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param("jobId") jobId: string,
  ): Promise<void> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
      jobId,
    );

    const initial = this.provisioningService.getJob(jobId);
    const requestId = resolveRequestId(req);

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Request-ID": requestId,
    });
    reply.raw.flushHeaders?.();

    const sendSnapshot = (snap: NodeProvisioningJobDto): void => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      reply.raw.write(`event: job\ndata: ${JSON.stringify(snap)}\n\n`);
      if (snap.status !== "running") {
        cleanup();
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    };

    let unsubscribe: (() => void) | null = null;
    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(": ping\n\n");
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = (): void => {
      clearInterval(heartbeat);
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    unsubscribe = this.provisioningService.subscribeJob(jobId, sendSnapshot);
    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);

    sendSnapshot(initial);
  }

  @Post("nodes/provisioning/jobs/:jobId/cancel")
  @HttpCode(HttpStatus.OK)
  public async cancelNodeProvisioningJob(
    @Req() req: FastifyRequest,
    @Param("jobId") jobId: string,
  ): Promise<{ data: NodeProvisioningJobDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_enrollment",
      jobId,
    );

    const cancelled = this.provisioningService.cancelJob(jobId);

    await this.authzService.recordAudit(auth, req, {
      action: "node.provisioning.cancel",
      targetType: "node_enrollment",
      targetId: cancelled.enrollmentId,
      details: {
        jobId: cancelled.jobId,
        status: cancelled.status,
      },
    });

    return { data: cancelled };
  }
}
