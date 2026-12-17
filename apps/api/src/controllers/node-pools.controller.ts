import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import {
  AssignNodeToPoolRequestSchema,
  CreateNodePoolRequestSchema,
  CreatePoolAllocationRequestSchema,
  SchedulePreviewRequestSchema,
  type HostDto,
  type NodePoolDto,
  type PoolAllocationDto,
  type ReadMeta,
  type SchedulePreviewResponse,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import {
  ControlPlaneError,
  paginateItems,
  parsePaginationQuery,
  resolveRequestId,
} from "../common/control-plane.error.js";
import { NodePoolsService } from "../nodes/node-pools.service.js";

const POLICY_DENIAL_CODES = new Set([
  "SHARED_MODE_GATED",
  "DEDICATED_HOST_OCCUPIED",
  "HOST_POLICY_DENIED",
]);

@Controller("v1")
export class NodePoolsController {
  public constructor(
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(NodePoolsService) private readonly nodePoolsService: NodePoolsService,
  ) {}

  @Get("node-pools")
  public async listNodePools(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{
    data: NodePoolDto[];
    meta: ReadMeta;
    page: { nextCursor: string | null; hasMore: boolean };
  }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(auth, req, "host.read", "node_pool");

    const pagination = parsePaginationQuery(rawQuery);
    const rawClusterId = rawQuery?.["clusterId"];
    const clusterId =
      typeof rawClusterId === "string" && rawClusterId.trim().length > 0
        ? rawClusterId.trim()
        : undefined;

    const items = await this.nodePoolsService.listPools(clusterId);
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

  @Post("node-pools")
  @HttpCode(HttpStatus.CREATED)
  public async createNodePool(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: NodePoolDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_pool",
    );

    const body = CreateNodePoolRequestSchema.parse(rawBody ?? {});
    const created = await this.nodePoolsService.createPool(body);

    await this.authzService.recordAudit(auth, req, {
      action: "node_pool.create",
      targetType: "node_pool",
      targetId: created.id,
      details: {
        clusterId: created.clusterId,
        slug: created.slug,
        isolationPolicy: created.isolationPolicy,
        dedicatedOrganizationId: created.dedicatedOrganizationId,
        allowCustomCompose: created.allowCustomCompose,
      },
    });

    return { data: created };
  }

  @Post("node-pools/:poolId/nodes")
  @HttpCode(HttpStatus.OK)
  public async assignNodeToPool(
    @Req() req: FastifyRequest,
    @Param("poolId") poolId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: HostDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "node_pool",
      poolId,
    );

    const body = AssignNodeToPoolRequestSchema.parse(rawBody ?? {});

    try {
      const updatedHost = await this.nodePoolsService.assignNodeToPool(poolId, body.hostId);

      await this.authzService.recordAudit(auth, req, {
        action: "node_pool.node.assign",
        targetType: "node_pool",
        targetId: poolId,
        details: {
          hostId: updatedHost.id,
          nodePoolId: updatedHost.nodePoolId ?? poolId,
          sharedReadinessReady: updatedHost.sharedReadiness?.ready ?? null,
        },
      });

      return { data: updatedHost };
    } catch (err) {
      if (err instanceof ControlPlaneError && POLICY_DENIAL_CODES.has(err.code)) {
        await this.authzService.recordDeniedAudit(auth, req, {
          organizationId: null,
          action: "node_pool.node.assign",
          targetType: "node_pool",
          targetId: poolId,
          reason: err.message,
          details: {
            hostId: body.hostId,
            errorCode: err.code,
          },
        });
      }
      throw err;
    }
  }

  @Get("node-pools/:poolId/allocations")
  public async listPoolAllocations(
    @Req() req: FastifyRequest,
    @Param("poolId") poolId: string,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{
    data: PoolAllocationDto[];
    meta: ReadMeta;
    page: { nextCursor: string | null; hasMore: boolean };
  }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "allocation.read",
      "pool_allocation",
      poolId,
    );

    const pagination = parsePaginationQuery(rawQuery);
    const items = await this.nodePoolsService.listAllocations(poolId);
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

  @Post("node-pools/:poolId/allocations")
  @HttpCode(HttpStatus.CREATED)
  public async createPoolAllocation(
    @Req() req: FastifyRequest,
    @Param("poolId") poolId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: PoolAllocationDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "allocation.create",
      "pool_allocation",
      poolId,
    );

    const body = CreatePoolAllocationRequestSchema.parse(rawBody ?? {});

    try {
      const created = await this.nodePoolsService.createAllocation(poolId, body);

      await this.authzService.recordAudit(auth, req, {
        organizationId: created.organizationId,
        action: "node_pool.allocation.create",
        targetType: "pool_allocation",
        targetId: created.id,
        details: {
          nodePoolId: created.nodePoolId,
          maxWorkloads: created.maxWorkloads,
          maxReplicas: created.maxReplicas,
          maxCpuMilli: created.maxCpuMilli,
          maxMemoryBytes: created.maxMemoryBytes,
          maxStorageBytes: created.maxStorageBytes,
        },
      });

      return { data: created };
    } catch (err) {
      if (err instanceof ControlPlaneError && POLICY_DENIAL_CODES.has(err.code)) {
        await this.authzService.recordDeniedAudit(auth, req, {
          organizationId: body.organizationId,
          action: "node_pool.allocation.create",
          targetType: "pool_allocation",
          targetId: poolId,
          reason: err.message,
          details: {
            errorCode: err.code,
          },
        });
      }
      throw err;
    }
  }

  @Post("node-pools/:poolId/schedule-preview")
  @HttpCode(HttpStatus.OK)
  public async previewNodePoolSchedule(
    @Req() req: FastifyRequest,
    @Param("poolId") poolId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: SchedulePreviewResponse }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.read",
      "node_pool",
      poolId,
    );

    const body = SchedulePreviewRequestSchema.parse(rawBody ?? {});
    const preview = await this.nodePoolsService.previewSchedule(poolId, body);

    return { data: preview };
  }

  @Get("hosts/:hostId/shared-readiness")
  public async getHostSharedReadiness(
    @Req() req: FastifyRequest,
    @Param("hostId") hostId: string,
  ): Promise<{ data: SharedReadinessReport }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.read",
      "host",
      hostId,
    );

    const report = await this.nodePoolsService.probeHostSharedReadiness(hostId);
    return { data: report };
  }
}
