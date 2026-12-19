import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from "@nestjs/common";
import {
  BindManagedServiceRequestSchema,
  ConfigureWorkloadHaRequestSchema,
  CreateManagedServiceRequestSchema,
  RecordObserverReportRequestSchema,
  TenantComposeImportRequestSchema,
  type ManagedServiceDto,
  type NodeFailoverDecisionDto,
  type TenantBackupKeyMetadataDto,
  type WorkloadManagedServiceBindingDto,
  type WorkloadReplicaDto,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { AuthzContextService } from "../auth/authz-context.service.js";
import {
  extractClientIp,
  extractRawHeader,
  resolveRequestId,
} from "../common/control-plane.error.js";
import type { AuditRequestContext } from "../ha/ha-helpers.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { QuorumFailoverService, type NodeObserverReportDto } from "../ha/quorum-failover.service.js";
import { TenantBackupKeysService } from "../ha/tenant-backup-keys.service.js";
import {
  WorkloadHaService,
  type ConfigureWorkloadHaResult,
  type TenantComposeImportPreview,
} from "../ha/workload-ha.service.js";

const EmptyBodySchema = z.object({}).strict();

const RecordObserverReportBodySchema = RecordObserverReportRequestSchema.extend({
  observedAt: z.string().datetime({ offset: true }).optional(),
}).strict();

const EvaluateFailoverBodySchema = z
  .object({
    graceWindowMs: z.number().int().min(0).max(3_600_000).optional(),
    now: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

function requestAuditContext(req: FastifyRequest): AuditRequestContext {
  return {
    ipAddress: extractClientIp(req),
    userAgent:
      extractRawHeader(
        req.headers as Record<string, string | string[] | undefined>,
        "user-agent",
      ) ?? null,
    requestId: resolveRequestId(req),
  };
}

@Controller("v1")
export class HaWorkloadsController {
  public constructor(
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(ManagedServicesService) private readonly managedServices: ManagedServicesService,
    @Inject(TenantBackupKeysService) private readonly tenantBackupKeys: TenantBackupKeysService,
    @Inject(WorkloadHaService) private readonly workloadHa: WorkloadHaService,
    @Inject(QuorumFailoverService) private readonly quorumFailover: QuorumFailoverService,
  ) {}

  @Get("organizations/:orgId/managed-services")
  public async listManagedServices(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
  ): Promise<{ data: ManagedServiceDto[] }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.read",
      targetType: "managed_service",
    });

    return { data: await this.managedServices.listManagedServices(orgId) };
  }

  @Post("organizations/:orgId/managed-services")
  @HttpCode(HttpStatus.CREATED)
  public async createManagedService(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: ManagedServiceDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.create",
      targetType: "managed_service",
    });

    const body = CreateManagedServiceRequestSchema.parse(rawBody ?? {});
    return {
      data: await this.managedServices.createManagedService({
        organizationId: orgId,
        clusterId: body.clusterId,
        nodePoolId: body.nodePoolId,
        kind: body.kind,
        mode: body.mode,
        external: body.external,
        name: body.name,
        haTier: body.haTier,
        actorUserId: auth.user.id,
        requestContext: requestAuditContext(req),
      }),
    };
  }

  @Post("organizations/:orgId/managed-services/:serviceId/rotate-credentials")
  @HttpCode(HttpStatus.OK)
  public async rotateManagedServiceCredentials(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("serviceId") serviceId: string,
    @Body() body?: unknown,
  ): Promise<{ data: ManagedServiceDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.update",
      targetType: "managed_service",
      targetId: serviceId,
      resource: { id: serviceId, organizationId: orgId },
    });

    return {
      data: await this.managedServices.rotateCredentials({
        organizationId: orgId,
        serviceId,
        actorUserId: auth.user.id,
        requestContext: requestAuditContext(req),
        rawBody: body,
      }),
    };
  }

  @Get("organizations/:orgId/app-stacks/:stackId/managed-services")
  public async listWorkloadManagedServiceBindings(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
  ): Promise<{ data: WorkloadManagedServiceBindingDto[] }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.read",
      targetType: "app_stack",
      targetId: stackId,
      resource: { id: stackId, organizationId: orgId },
    });

    return { data: await this.managedServices.listBindings(orgId, stackId) };
  }

  @Post("organizations/:orgId/app-stacks/:stackId/managed-services")
  @HttpCode(HttpStatus.CREATED)
  public async bindManagedServiceToWorkload(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: WorkloadManagedServiceBindingDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.update",
      targetType: "app_stack",
      targetId: stackId,
      resource: { id: stackId, organizationId: orgId },
    });

    const body = BindManagedServiceRequestSchema.parse(rawBody ?? {});
    return {
      data: await this.managedServices.bindToWorkload({
        organizationId: orgId,
        stackId,
        managedServiceId: body.managedServiceId,
        envPrefix: body.envPrefix,
        actorUserId: auth.user.id,
        requestContext: requestAuditContext(req),
      }),
    };
  }

  @Get("organizations/:orgId/app-stacks/:stackId/replicas")
  public async listWorkloadReplicas(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
  ): Promise<{ data: WorkloadReplicaDto[] }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.read",
      targetType: "app_stack",
      targetId: stackId,
      resource: { id: stackId, organizationId: orgId },
    });

    return { data: await this.workloadHa.listWorkloadReplicas(orgId, stackId) };
  }

  @Put("organizations/:orgId/app-stacks/:stackId/ha")
  @HttpCode(HttpStatus.OK)
  public async configureWorkloadHa(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: ConfigureWorkloadHaResult }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.update",
      targetType: "app_stack",
      targetId: stackId,
      resource: { id: stackId, organizationId: orgId },
    });

    const body = ConfigureWorkloadHaRequestSchema.parse(rawBody ?? {});
    return {
      data: await this.workloadHa.configureWorkloadHa({
        organizationId: orgId,
        stackId,
        input: body,
        actorUserId: auth.user.id,
        requestContext: requestAuditContext(req),
      }),
    };
  }

  @Post("organizations/:orgId/app-stacks/import-compose")
  @HttpCode(HttpStatus.OK)
  public async importTenantCompose(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: TenantComposeImportPreview }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "app.create",
      targetType: "app_stack",
    });

    const body = TenantComposeImportRequestSchema.parse(rawBody ?? {});
    return {
      data: await this.workloadHa.importTenantCompose({
        organizationId: orgId,
        input: body,
        actorUserId: auth.user.id,
        requestContext: requestAuditContext(req),
      }),
    };
  }

  @Post("organizations/:orgId/backup-key/ensure")
  @HttpCode(HttpStatus.OK)
  public async ensureTenantBackupKey(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: TenantBackupKeyMetadataDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "site.backups.manage",
      targetType: "tenant_backup_key",
    });

    EmptyBodySchema.parse(rawBody ?? {});
    return {
      data: await this.tenantBackupKeys.ensureTenantBackupKey(
        orgId,
        auth.user.id,
        requestAuditContext(req),
      ),
    };
  }

  @Post("ha/observer-reports")
  @HttpCode(HttpStatus.OK)
  public async recordObserverReport(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: NodeObserverReportDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "ha_observer_report",
    );

    const body = RecordObserverReportBodySchema.parse(rawBody ?? {});
    return {
      data: await this.quorumFailover.recordObserverReport({
        targetHostId: body.targetHostId,
        observerHostId: body.observerHostId,
        observerFaultDomainId: body.observerFaultDomainId,
        observedStatus: body.observedStatus,
        ...(body.observedAt ? { now: new Date(body.observedAt) } : {}),
      }),
    };
  }

  @Post("ha/nodes/:hostId/evaluate-failover")
  @HttpCode(HttpStatus.OK)
  public async evaluateNodeFailover(
    @Req() req: FastifyRequest,
    @Param("hostId") hostId: string,
    @Body() rawBody: unknown,
  ): Promise<{ data: NodeFailoverDecisionDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "host",
      hostId,
    );

    const body = EvaluateFailoverBodySchema.parse(rawBody ?? {});
    return {
      data: await this.quorumFailover.evaluateAndExecuteNodeFailover({
        targetHostId: hostId,
        actorUserId: auth.user.id,
        ...(body.graceWindowMs !== undefined ? { graceWindowMs: body.graceWindowMs } : {}),
        ...(body.now !== undefined ? { now: new Date(body.now) } : {}),
        requestContext: requestAuditContext(req),
      }),
    };
  }
}
