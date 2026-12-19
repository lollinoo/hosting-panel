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
  Put,
  Query,
  Req,
} from "@nestjs/common";
import {
  RequestAcmeCertificateInputSchema,
  UpsertDnsFailoverRecordRequestSchema,
  type AcmeIssueResultDto,
  type DnsFailoverRecordDto,
  type EdgeDnsFailoverStatusDto,
  type EdgeDnsVerifyResultDto,
  type EdgeTlsFleetStatusDto,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { AcmeBrokerService } from "../certificates/acme-broker.service.js";
import { TlsPublishService } from "../certificates/tls-publish.service.js";
import { EdgeDnsFailoverService } from "../dns/edge-dns-failover.service.js";
import { EdgeDnsReconcilerService } from "../dns/edge-dns-reconciler.service.js";

const EdgeTlsSyncBodySchema = z
  .object({
    clusterId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

function optionalTrimmedQuery(
  rawQuery: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const val = rawQuery?.[key];
  if (typeof val !== "string") {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

@Controller("v1")
export class EdgeTlsDnsController {
  public constructor(
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(TlsPublishService) private readonly tlsPublish: TlsPublishService,
    @Inject(AcmeBrokerService) private readonly acmeBroker: AcmeBrokerService,
    @Inject(EdgeDnsFailoverService) private readonly edgeDnsFailover: EdgeDnsFailoverService,
    @Inject(EdgeDnsReconcilerService) private readonly edgeDnsReconciler: EdgeDnsReconcilerService,
  ) {}

  @Get("edge/tls-status")
  public async getEdgeTlsStatus(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{ data: EdgeTlsFleetStatusDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(auth, req, "host.read", "edge_tls");

    const clusterId = optionalTrimmedQuery(rawQuery, "clusterId");
    return { data: await this.tlsPublish.getEdgeFleetStatus(clusterId) };
  }

  @Post("edge/tls-sync")
  @HttpCode(HttpStatus.OK)
  public async syncEdgeTlsFleet(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: EdgeTlsFleetStatusDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "edge_tls",
    );

    const body = EdgeTlsSyncBodySchema.parse(rawBody ?? {});
    const status = await this.tlsPublish.publishToEdgeFleet(body.clusterId);

    await this.authzService.recordAudit(auth, req, {
      action: "edge.tls.sync",
      targetType: "edge_tls",
      targetId: body.clusterId ?? "all",
      details: {
        clusterId: body.clusterId ?? null,
        desiredGeneration: status.desiredGeneration,
        totalEdges: status.totalEdges,
        convergedEdges: status.convergedEdges,
        allConverged: status.allConverged,
      },
    });

    return { data: status };
  }

  @Post("certificates/acme/issue")
  @HttpCode(HttpStatus.CREATED)
  public async issueAcmeCertificate(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: AcmeIssueResultDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "tls_certificate",
    );

    const body = RequestAcmeCertificateInputSchema.parse(rawBody ?? {});
    const issued = await this.acmeBroker.issueCertificate({
      ...body,
      actorUserId: auth.user.id,
    });

    await this.authzService.recordAudit(auth, req, {
      organizationId: body.organizationId,
      action: "certificate.acme.issue",
      targetType: "tls_certificate",
      targetId: issued.certificateId,
      details: {
        certificateId: issued.certificateId,
        versionId: issued.versionId,
        domains: issued.domains,
        challengeKind: body.challengeKind,
        edgeSyncTriggered: issued.edgeSyncTriggered,
      },
    });

    return { data: issued };
  }

  @Get("edge/dns-failover")
  public async listDnsFailoverRecords(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{ data: DnsFailoverRecordDto[] }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(auth, req, "host.read", "dns_failover");

    const clusterId = optionalTrimmedQuery(rawQuery, "clusterId");
    const organizationId = optionalTrimmedQuery(rawQuery, "organizationId");
    const records = await this.edgeDnsFailover.listRecords({
      ...(clusterId !== undefined ? { clusterId } : {}),
      ...(organizationId !== undefined ? { organizationId } : {}),
    });

    return { data: records };
  }

  @Put("edge/dns-failover")
  @HttpCode(HttpStatus.OK)
  public async upsertDnsFailoverRecord(
    @Req() req: FastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{ data: DnsFailoverRecordDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "dns_failover",
    );

    const body = UpsertDnsFailoverRecordRequestSchema.parse(rawBody ?? {});
    const record = await this.edgeDnsFailover.upsertRecord(body);

    await this.authzService.recordAudit(auth, req, {
      organizationId: record.organizationId,
      action: "edge.dns_failover.upsert",
      targetType: "dns_failover_record",
      targetId: record.id,
      details: {
        clusterId: record.clusterId,
        hostname: record.hostname,
        mode: record.mode,
        ttlSeconds: record.ttlSeconds,
        activeIps: record.activeIps,
        healthStatus: record.healthStatus,
      },
    });

    return { data: record };
  }

  @Get("edge/dns-failover/status")
  public async getDnsFailoverStatus(
    @Req() req: FastifyRequest,
  ): Promise<{ data: EdgeDnsFailoverStatusDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(auth, req, "host.read", "dns_failover");

    return { data: await this.edgeDnsReconciler.getStatus() };
  }

  @Post("edge/dns-failover/:recordId/verify")
  @HttpCode(HttpStatus.OK)
  public async verifyDnsFailoverRecord(
    @Req() req: FastifyRequest,
    @Param("recordId") recordId: string,
  ): Promise<{ data: EdgeDnsVerifyResultDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "dns_failover_record",
      recordId,
    );

    const { result, organizationId } = await this.edgeDnsFailover.verifyRecordWithContext(recordId);

    await this.authzService.recordAudit(auth, req, {
      organizationId,
      action: "edge.dns_failover.verify",
      targetType: "dns_failover_record",
      targetId: recordId,
      details: {
        hostname: result.hostname,
        status: result.status,
        verified: result.verified,
        inSync: result.inSync,
        provider: result.provider,
      },
    });

    return { data: result };
  }

  @Post("edge/dns-failover/:recordId/sync")
  @HttpCode(HttpStatus.OK)
  public async syncDnsFailoverRecord(
    @Req() req: FastifyRequest,
    @Param("recordId") recordId: string,
  ): Promise<{ data: DnsFailoverRecordDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "dns_failover_record",
      recordId,
    );

    const record = await this.edgeDnsFailover.syncRecord(recordId);

    await this.authzService.recordAudit(auth, req, {
      organizationId: record.organizationId,
      action: "edge.dns_failover.sync",
      targetType: "dns_failover_record",
      targetId: record.id,
      details: {
        clusterId: record.clusterId,
        hostname: record.hostname,
        activeIps: record.activeIps,
        healthStatus: record.healthStatus,
      },
    });

    return { data: record };
  }

  @Delete("edge/dns-failover/:recordId")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async deleteDnsFailoverRecord(
    @Req() req: FastifyRequest,
    @Param("recordId") recordId: string,
  ): Promise<void> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.security.manage",
      "dns_failover_record",
      recordId,
    );

    const deleted = await this.edgeDnsFailover.deleteRecord(recordId);

    await this.authzService.recordAudit(auth, req, {
      organizationId: deleted.organizationId,
      action: "edge.dns_failover.delete",
      targetType: "dns_failover_record",
      targetId: deleted.id,
      details: {
        clusterId: deleted.clusterId,
        hostname: deleted.hostname,
      },
    });
  }

  @Get("edge/dns-failover/zone/:clusterId")
  public async renderClusterDnsZone(
    @Req() req: FastifyRequest,
    @Param("clusterId") clusterId: string,
  ): Promise<{ data: { clusterId: string; zoneText: string } }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requirePlatformPermission(
      auth,
      req,
      "host.read",
      "cluster",
      clusterId,
    );

    return { data: await this.edgeDnsFailover.renderClusterZone(clusterId) };
  }
}
