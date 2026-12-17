import { Inject, Injectable } from "@nestjs/common";
import {
  BindManagedServiceRequestSchema,
  CreateManagedServiceRequestSchema,
  ManagedServiceDtoSchema,
  WorkloadManagedServiceBindingDtoSchema,
  type HaTier,
  type ManagedServiceDto,
  type ManagedServiceKind,
  type WorkloadManagedServiceBindingDto,
} from "@hosting-panel/contracts";
import {
  and,
  appStacks,
  bindManagedServiceToWorkload,
  createManagedService as createManagedServiceRepo,
  eq,
  findClusterById,
  findManagedServiceById,
  findNodePoolById,
  isNull,
  listManagedServices as listManagedServicesRepo,
  listWorkloadManagedServiceBindings,
  rotateManagedServiceCredentials,
  toManagedServiceDto,
  toWorkloadManagedServiceBindingDto,
  type DatabaseClient,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import {
  MANAGED_SERVICE_ENDPOINT_PORTS,
  generateManagedServiceCredentials,
  recordHaAuditEvent,
  rethrowAsControlPlaneError,
  type AuditRequestContext,
} from "./ha-helpers.js";

export interface CreateManagedServiceInput {
  readonly organizationId: string;
  readonly clusterId: string;
  readonly nodePoolId?: string | null;
  readonly kind: ManagedServiceKind;
  readonly name: string;
  readonly haTier?: HaTier;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface RotateManagedServiceCredentialsInput {
  readonly organizationId: string;
  readonly serviceId: string;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface BindManagedServiceInput {
  readonly organizationId: string;
  readonly stackId: string;
  readonly managedServiceId: string;
  readonly envPrefix: string;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

@Injectable()
export class ManagedServicesService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
  ) {}

  public async listManagedServices(organizationId: string): Promise<ManagedServiceDto[]> {
    const records = await listManagedServicesRepo(this.dbClient.db, { organizationId });
    return records.map((record) => ManagedServiceDtoSchema.parse(toManagedServiceDto(record)));
  }

  public async getManagedService(organizationId: string, serviceId: string): Promise<ManagedServiceDto> {
    const record = await findManagedServiceById(this.dbClient.db, serviceId, organizationId);
    if (!record) {
      throw new ControlPlaneError("NOT_FOUND", `Managed service '${serviceId}' not found.`);
    }
    return ManagedServiceDtoSchema.parse(toManagedServiceDto(record));
  }

  public async createManagedService(input: CreateManagedServiceInput): Promise<ManagedServiceDto> {
    const parsed = CreateManagedServiceRequestSchema.parse({
      clusterId: input.clusterId,
      nodePoolId: input.nodePoolId ?? undefined,
      kind: input.kind,
      name: input.name,
      haTier: input.haTier,
    });

    const cluster = await findClusterById(this.dbClient.db, parsed.clusterId);
    if (!cluster) {
      throw new ControlPlaneError("NOT_FOUND", `Cluster '${parsed.clusterId}' not found.`);
    }

    if (parsed.nodePoolId !== undefined) {
      const pool = await findNodePoolById(this.dbClient.db, parsed.nodePoolId);
      if (!pool) {
        throw new ControlPlaneError("NOT_FOUND", `Node pool '${parsed.nodePoolId}' not found.`);
      }
      if (pool.clusterId !== cluster.id) {
        throw new ControlPlaneError(
          "VALIDATION_ERROR",
          `Node pool '${pool.id}' does not belong to cluster '${cluster.id}'.`,
        );
      }
      if (
        pool.isolationPolicy === "dedicated" &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== input.organizationId
      ) {
        throw new ControlPlaneError("NOT_FOUND", `Node pool '${parsed.nodePoolId}' not found.`);
      }
    }

    const endpointHost = `${parsed.name}.${parsed.kind}.internal`;
    const endpointPort = MANAGED_SERVICE_ENDPOINT_PORTS[parsed.kind];
    const credentials = generateManagedServiceCredentials(parsed.kind, parsed.name);

    try {
      const created = await this.dbClient.db.transaction(async (tx) => {
        const record = await createManagedServiceRepo(tx, {
          organizationId: input.organizationId,
          clusterId: parsed.clusterId,
          nodePoolId: parsed.nodePoolId ?? null,
          kind: parsed.kind,
          name: parsed.name,
          haTier: parsed.haTier,
          endpointHost,
          endpointPort,
          credentials,
          masterKey: this.config.secretsMasterKey,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "managed_service.create",
          targetType: "managed_service",
          targetId: record.id,
          requestContext: input.requestContext,
          details: {
            clusterId: record.clusterId,
            nodePoolId: record.nodePoolId,
            kind: record.kind,
            name: record.name,
            haTier: record.haTier,
            endpointHost: record.endpointHost,
            endpointPort: record.endpointPort,
            credentialVersion: record.credentialVersion,
            fencingEpoch: record.fencingEpoch,
          },
        });

        return record;
      });

      return ManagedServiceDtoSchema.parse(toManagedServiceDto(created));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async rotateCredentials(input: RotateManagedServiceCredentialsInput): Promise<ManagedServiceDto> {
    const existing = await findManagedServiceById(
      this.dbClient.db,
      input.serviceId,
      input.organizationId,
    );
    if (!existing) {
      throw new ControlPlaneError("NOT_FOUND", `Managed service '${input.serviceId}' not found.`);
    }

    const newCredentials = generateManagedServiceCredentials(existing.kind, existing.name);

    try {
      const rotated = await this.dbClient.db.transaction(async (tx) => {
        const updated = await rotateManagedServiceCredentials(tx, {
          id: existing.id,
          organizationId: input.organizationId,
          masterKey: this.config.secretsMasterKey,
          newCredentials,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "managed_service.credentials.rotate",
          targetType: "managed_service",
          targetId: updated.id,
          requestContext: input.requestContext,
          details: {
            kind: updated.kind,
            name: updated.name,
            credentialVersion: updated.credentialVersion,
            fencingEpoch: updated.fencingEpoch,
          },
        });

        return updated;
      });

      return ManagedServiceDtoSchema.parse(toManagedServiceDto(rotated));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async bindToWorkload(input: BindManagedServiceInput): Promise<WorkloadManagedServiceBindingDto> {
    const parsed = BindManagedServiceRequestSchema.parse({
      managedServiceId: input.managedServiceId,
      envPrefix: input.envPrefix,
    });

    try {
      const binding = await this.dbClient.db.transaction(async (tx) => {
        const created = await bindManagedServiceToWorkload(tx, {
          organizationId: input.organizationId,
          stackId: input.stackId,
          managedServiceId: parsed.managedServiceId,
          envPrefix: parsed.envPrefix,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "workload.managed_service.bind",
          targetType: "app_stack",
          targetId: input.stackId,
          requestContext: input.requestContext,
          details: {
            bindingId: created.id,
            managedServiceId: created.managedServiceId,
            managedServiceKind: created.managedServiceKind,
            envPrefix: created.envPrefix,
            credentialVersion: created.credentialVersion,
          },
        });

        return created;
      });

      return WorkloadManagedServiceBindingDtoSchema.parse(toWorkloadManagedServiceBindingDto(binding));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async listBindings(
    organizationId: string,
    stackId: string,
  ): Promise<WorkloadManagedServiceBindingDto[]> {
    const [stack] = await this.dbClient.db
      .select({ id: appStacks.id })
      .from(appStacks)
      .where(
        and(
          eq(appStacks.id, stackId),
          eq(appStacks.organizationId, organizationId),
          isNull(appStacks.deletedAt),
        ),
      )
      .limit(1);

    if (!stack) {
      throw new ControlPlaneError("NOT_FOUND", `Workload '${stackId}' not found.`);
    }

    const bindings = await listWorkloadManagedServiceBindings(this.dbClient.db, {
      stackId,
      organizationId,
    });

    return bindings.map((binding) =>
      WorkloadManagedServiceBindingDtoSchema.parse(toWorkloadManagedServiceBindingDto(binding)),
    );
  }
}
