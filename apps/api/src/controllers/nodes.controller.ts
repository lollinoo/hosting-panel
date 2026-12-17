import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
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
  NodeTunnelComponentSchema,
  NodeTunnelRpcResponseFrameSchema,
  type ClusterDto,
  type CompleteNodeEnrollmentRequest,
  type CompleteNodeEnrollmentResponse,
  type FaultDomainDto,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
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
import { NodeTunnelHubService } from "../nodes/node-tunnel-hub.service.js";
import { NodesService } from "../nodes/nodes.service.js";

@Controller("v1")
export class NodesController {
  public constructor(
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(NodesService) private readonly nodesService: NodesService,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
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
        wireguardCidr: created.wireguardCidr,
      },
    });

    return { data: created };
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
}
