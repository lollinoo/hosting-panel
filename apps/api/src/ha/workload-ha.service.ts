import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_STACK_DIGEST_PATTERN,
  ConfigureWorkloadHaRequestSchema,
  TenantComposeImportRequestSchema,
  WorkloadReplicaDtoSchema,
  type ConfigureWorkloadHaRequest,
  type BackupTargetKind,
  type HaTier,
  type TenantComposeImportRequest,
  type WorkloadReplicaDto,
} from "@hosting-panel/contracts";
import {
  and,
  appStackRevisions,
  appStackVolumes,
  appStacks,
  backupTargets,
  configureWorkloadHaSettings,
  eq,
  findNodePoolById,
  findPoolAllocation,
  hostAllocations,
  hosts,
  inArray,
  isNull,
  listPoolCandidateNodes,
  listWorkloadManagedServiceBindings,
  listWorkloadReplicas as listWorkloadReplicasRepo,
  replaceWorkloadReplicas,
  toWorkloadReplicaDto,
  type DatabaseClient,
} from "@hosting-panel/database";
import { isStackExecutor, type DockerExecutorPort } from "@hosting-panel/executor-contracts";
import {
  evaluateHaTierPolicy,
  evaluatePoolAllocationQuota,
  evaluateTenantComposeImportPolicy,
  importComposeToAppTemplate,
  listComposeImages,
  scheduleWorkloadReplicas,
  validateAppTemplateSource,
  type ComposeImportNote,
} from "@hosting-panel/policy-engine";
import { RegistryLoginsService } from "../app-stacks/registry-logins.service.js";
import { isRegistryRefusal, registryLookupFailed } from "../app-stacks/registry-lookup.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import {
  assertNodePoolTenantAccess,
  recordHaAuditEvent,
  rethrowAsControlPlaneError,
  stackFencingWorkloadId,
  type AuditRequestContext,
} from "./ha-helpers.js";

const DEFAULT_REPLICA_CPU_MILLI = 250;
const DEFAULT_REPLICA_MEMORY_BYTES = 256 * 1024 * 1024;
const DEFAULT_REPLICA_STORAGE_BYTES = 0;

export interface ConfigureWorkloadHaInput {
  readonly organizationId: string;
  readonly stackId: string;
  readonly input: ConfigureWorkloadHaRequest;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface ConfigureWorkloadHaResult {
  readonly stackId: string;
  readonly haTier: HaTier;
  readonly desiredReplicas: number;
  readonly fencingEpoch: number;
  readonly nodePoolId: string;
  readonly replicas: WorkloadReplicaDto[];
}

export interface ImportTenantComposeInput {
  readonly organizationId: string;
  readonly input: TenantComposeImportRequest;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface TenantComposeImportedServicePreview {
  readonly key: string;
  readonly image: string;
  readonly profile: "strict" | "standard";
  readonly expose: number[];
  readonly dependsOn: string[];
  readonly volumes: Array<{
    readonly volumeKey: string;
    readonly containerPath: string;
    readonly readOnly: boolean;
  }>;
  readonly limits: {
    readonly cpuMilli: number;
    readonly memoryBytes: string;
  };
}

export interface TenantComposeImportPreview {
  readonly accepted: true;
  readonly nodePoolId: string;
  readonly name: string;
  readonly services: TenantComposeImportedServicePreview[];
  readonly warnings: ComposeImportNote[];
}

@Injectable()
export class WorkloadHaService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Optional() @Inject(RegistryLoginsService) private readonly logins?: RegistryLoginsService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  public async configureWorkloadHa(
    params: ConfigureWorkloadHaInput,
  ): Promise<ConfigureWorkloadHaResult> {
    const parsed = ConfigureWorkloadHaRequestSchema.parse(params.input);

    const [stack] = await this.dbClient.db
      .select()
      .from(appStacks)
      .where(
        and(
          eq(appStacks.id, params.stackId),
          eq(appStacks.organizationId, params.organizationId),
          isNull(appStacks.deletedAt),
        ),
      )
      .limit(1);

    if (!stack) {
      throw new ControlPlaneError("NOT_FOUND", `Workload '${params.stackId}' not found.`);
    }

    const previousHaTier = stack.haTier;

    const pool = await findNodePoolById(this.dbClient.db, parsed.nodePoolId);
    if (!pool) {
      throw new ControlPlaneError("NOT_FOUND", `Node pool '${parsed.nodePoolId}' not found.`);
    }

    assertNodePoolTenantAccess(pool, params.organizationId);

    if (pool.status !== "active") {
      throw new ControlPlaneError(
        "HOST_POLICY_DENIED",
        `Node pool '${pool.id}' is not active for workload placement.`,
      );
    }

    let perReplicaCpuMilli = DEFAULT_REPLICA_CPU_MILLI;
    let perReplicaMemoryBytes = DEFAULT_REPLICA_MEMORY_BYTES;
    const revisionId = stack.desiredRevisionId ?? stack.appliedRevisionId;
    if (revisionId) {
      const [rev] = await this.dbClient.db
        .select({
          cpuMilli: appStackRevisions.cpuMilli,
          memoryBytes: appStackRevisions.memoryBytes,
        })
        .from(appStackRevisions)
        .where(eq(appStackRevisions.id, revisionId))
        .limit(1);
      if (rev) {
        if (rev.cpuMilli > 0) perReplicaCpuMilli = rev.cpuMilli;
        if (rev.memoryBytes > 0) perReplicaMemoryBytes = rev.memoryBytes;
      }
    }

    const allocation = await findPoolAllocation(
      this.dbClient.db,
      params.organizationId,
      parsed.nodePoolId,
    );
    if (allocation) {
      const quotaResult = evaluatePoolAllocationQuota({
        allocation,
        demand: {
          workloads: stack.nodePoolId === parsed.nodePoolId ? 0 : 1,
          replicas: parsed.desiredReplicas,
          perReplicaCpuMilli,
          perReplicaMemoryBytes,
          perReplicaStorageBytes: DEFAULT_REPLICA_STORAGE_BYTES,
        },
      });
      if (!quotaResult.allowed) {
        throw new ControlPlaneError(quotaResult.errorCode, quotaResult.reason);
      }
    }

    const bindings = await listWorkloadManagedServiceBindings(this.dbClient.db, {
      stackId: stack.id,
      organizationId: params.organizationId,
    });
    const boundManagedServiceKinds = bindings.map((binding) => binding.managedServiceKind);

    const stackVolumes = await this.dbClient.db
      .select({ volumeKey: appStackVolumes.volumeKey })
      .from(appStackVolumes)
      .where(eq(appStackVolumes.stackId, stack.id));
    const effectiveUsesLocalPosixStorage =
      parsed.usesLocalPosixStorage || stackVolumes.length > 0;

    let backupTargetKind: BackupTargetKind | null = null;
    let backupTargetFaultDomainId: string | null = null;
    if (parsed.backupTargetId !== undefined) {
      const [target] = await this.dbClient.db
        .select({
          id: backupTargets.id,
          kind: backupTargets.kind,
          enabled: backupTargets.enabled,
          faultDomainId: backupTargets.faultDomainId,
          archivedAt: backupTargets.archivedAt,
        })
        .from(backupTargets)
        .where(and(eq(backupTargets.id, parsed.backupTargetId), isNull(backupTargets.organizationId), isNull(backupTargets.archivedAt)))
        .limit(1);

      if (!target) {
        throw new ControlPlaneError(
          "NOT_FOUND",
          `Backup target '${parsed.backupTargetId}' not found.`,
        );
      }
      if (!target.enabled) {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          `Backup target '${parsed.backupTargetId}' is disabled.`,
        );
      }

      backupTargetKind = target.kind;
      backupTargetFaultDomainId = target.faultDomainId;
    }

    // Fail fast on tier/storage/target-kind constraints before scheduling.
    const preSchedulePolicy = evaluateHaTierPolicy({
      haTier: parsed.haTier,
      desiredReplicas: parsed.desiredReplicas,
      usesLocalPosixStorage: effectiveUsesLocalPosixStorage,
      boundManagedServiceKinds,
      backupTargetKind,
      backupTargetFaultDomainId,
      primaryFaultDomainId: null,
    });
    if (!preSchedulePolicy.allowed) {
      throw new ControlPlaneError(preSchedulePolicy.errorCode, preSchedulePolicy.reason);
    }

    const candidates = await listPoolCandidateNodes(this.dbClient.db, parsed.nodePoolId);
    const scheduleResult = scheduleWorkloadReplicas({
      poolIsolationPolicy: pool.isolationPolicy,
      nodes: candidates,
      request: {
        replicas: parsed.desiredReplicas,
        perReplicaCpuMilli,
        perReplicaMemoryBytes,
        perReplicaStorageBytes: DEFAULT_REPLICA_STORAGE_BYTES,
        requireDistinctFaultDomains: parsed.requireDistinctFaultDomains,
        requireDistinctNodes: parsed.haTier === "active-active",
      },
    });

    if (!scheduleResult.scheduled) {
      throw new ControlPlaneError(
        scheduleResult.errorCode ?? "QUOTA_EXCEEDED",
        scheduleResult.reason ?? "Unable to schedule workload replicas in the target node pool.",
      );
    }

    const primaryFaultDomainId = scheduleResult.placements[0]?.faultDomainId ?? null;
    const finalPolicy = evaluateHaTierPolicy({
      haTier: parsed.haTier,
      desiredReplicas: parsed.desiredReplicas,
      usesLocalPosixStorage: effectiveUsesLocalPosixStorage,
      boundManagedServiceKinds,
      backupTargetKind,
      backupTargetFaultDomainId,
      primaryFaultDomainId,
    });
    if (!finalPolicy.allowed) {
      throw new ControlPlaneError(finalPolicy.errorCode, finalPolicy.reason);
    }

    const chosenHostIds = [...new Set(scheduleResult.placements.map((p) => p.hostId))];

    try {
      const result = await this.dbClient.db.transaction(async (tx) => {
        const chosenHosts = await tx
          .select({
            id: hosts.id,
            wireguardIp: hosts.wireguardIp,
          })
          .from(hosts)
          .where(inArray(hosts.id, chosenHostIds));
        const wireguardByHost = new Map(chosenHosts.map((h) => [h.id, h.wireguardIp]));

        const updatedStack = await configureWorkloadHaSettings(tx, {
          stackId: stack.id,
          organizationId: params.organizationId,
          haTier: parsed.haTier,
          desiredReplicas: parsed.desiredReplicas,
          nodePoolId: parsed.nodePoolId,
          poolAllocationId: allocation?.id ?? null,
        });

        const fencingEpoch = Number(updatedStack.fencingEpoch);
        const replicaRole = parsed.haTier === "active-active" ? "active" : "primary";
        const now = new Date();

        const releaseHostIds = new Set<string>();
        if (previousHaTier === "warm-failover" && parsed.haTier !== "warm-failover") {
          const existingReplicas = await listWorkloadReplicasRepo(tx, {
            stackId: stack.id,
            organizationId: params.organizationId,
          });
          for (const replica of existingReplicas) {
            releaseHostIds.add(replica.hostId);
          }
          if (releaseHostIds.size === 0 && stack.hostAllocationId) {
            const [alloc] = await tx
              .select({ hostId: hostAllocations.hostId })
              .from(hostAllocations)
              .where(eq(hostAllocations.id, stack.hostAllocationId))
              .limit(1);
            if (alloc) {
              releaseHostIds.add(alloc.hostId);
            }
          }
        }

        const savedReplicas = await replaceWorkloadReplicas(tx, {
          stackId: stack.id,
          organizationId: params.organizationId,
          replicas: scheduleResult.placements.map((placement) => ({
            hostId: placement.hostId,
            replicaIndex: placement.replicaIndex,
            role: replicaRole,
            status: "running",
            fencingEpoch,
            wireguardIp: wireguardByHost.get(placement.hostId) ?? null,
            lastSeenAt: now,
          })),
        });

        await recordHaAuditEvent(tx, {
          actorUserId: params.actorUserId,
          organizationId: params.organizationId,
          action: "workload.ha.configure",
          targetType: "app_stack",
          targetId: stack.id,
          requestContext: params.requestContext,
          details: {
            haTier: updatedStack.haTier,
            desiredReplicas: updatedStack.desiredReplicas,
            fencingEpoch,
            nodePoolId: parsed.nodePoolId,
            poolAllocationId: allocation?.id ?? null,
            backupTargetId: parsed.backupTargetId ?? null,
            replicaHostIds: savedReplicas.map((r) => r.hostId),
          },
        });

        return {
          dto: {
            stackId: updatedStack.id,
            haTier: updatedStack.haTier,
            desiredReplicas: updatedStack.desiredReplicas,
            fencingEpoch,
            nodePoolId: updatedStack.nodePoolId ?? parsed.nodePoolId,
            replicas: savedReplicas.map((r) => WorkloadReplicaDtoSchema.parse(toWorkloadReplicaDto(r))),
          },
          releaseHostIds: [...releaseHostIds],
        };
      });

      // Best-effort release post-commit so leaving warm-failover never triggers watchdog self-fencing 45s later.
      if (previousHaTier === "warm-failover" && parsed.haTier !== "warm-failover") {
        const workloadId = stackFencingWorkloadId(stack.id);
        for (const hostId of result.releaseHostIds) {
          try {
            const executor = this.nodeRouter
              ? (await this.nodeRouter.resolveHostExecutor(hostId)).executor
              : this.dockerExecutor;
            await executor.releaseFencingLease?.(workloadId).catch(() => undefined);
          } catch {
            // Never fail an already-committed HA tier change on best-effort lease cleanup.
          }
        }
      }

      return result.dto;
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async listWorkloadReplicas(
    organizationId: string,
    stackId: string,
  ): Promise<WorkloadReplicaDto[]> {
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

    const replicas = await listWorkloadReplicasRepo(this.dbClient.db, {
      stackId,
      organizationId,
    });

    return replicas.map((replica) =>
      WorkloadReplicaDtoSchema.parse(toWorkloadReplicaDto(replica)),
    );
  }

  public async importTenantCompose(
    params: ImportTenantComposeInput,
  ): Promise<TenantComposeImportPreview> {
    const parsed = TenantComposeImportRequestSchema.parse(params.input);

    const pool = await findNodePoolById(this.dbClient.db, parsed.nodePoolId);
    if (!pool) {
      throw new ControlPlaneError("NOT_FOUND", `Node pool '${parsed.nodePoolId}' not found.`);
    }

    assertNodePoolTenantAccess(pool, params.organizationId);

    if (pool.status !== "active") {
      throw new ControlPlaneError(
        "HOST_POLICY_DENIED",
        `Node pool '${pool.id}' is not active for workload import.`,
      );
    }

    const policy = evaluateTenantComposeImportPolicy({
      poolIsolationPolicy: pool.isolationPolicy,
      allowCustomCompose: pool.allowCustomCompose,
    });
    if (!policy.allowed) {
      throw new ControlPlaneError(policy.errorCode, policy.reason);
    }

    const digests = await this.#resolveImageDigests(listComposeImages(parsed.composeYaml));
    const imported = importComposeToAppTemplate({
      compose: parsed.composeYaml,
      name: parsed.name,
      digests,
    });

    if (!imported.ok) {
      const refusedNotes = imported.report.filter((note) => note.level === "refused");
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        refusedNotes[0]?.message ?? "Docker Compose file was rejected by security policy.",
        {
          details: refusedNotes.map((note) => ({
            ...(note.path.length > 0 ? { field: note.path } : {}),
            message: note.message,
            reason: note.code,
          })),
        },
      );
    }

    const validated = validateAppTemplateSource(imported.source);
    if (!validated.ok) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Imported Compose draft failed template security validation.",
        {
          details: validated.errors.map((issue) => ({
            ...(issue.path.length > 0 ? { field: issue.path } : {}),
            message: issue.message,
            reason: issue.code,
          })),
        },
      );
    }

    const services: TenantComposeImportedServicePreview[] = validated.spec.services.map((svc) => ({
      key: svc.key,
      image: svc.image.tag
        ? `${svc.image.name}:${svc.image.tag}@${svc.image.digest}`
        : `${svc.image.name}@${svc.image.digest}`,
      profile: "profile" in svc ? svc.profile : "strict",
      expose: [...svc.expose],
      dependsOn: [...svc.dependsOn],
      volumes: svc.volumes.map((v) => ({
        volumeKey: v.volumeKey,
        containerPath: v.containerPath,
        readOnly: v.readOnly,
      })),
      limits: {
        cpuMilli: svc.limits.cpuMilli,
        memoryBytes: svc.limits.memoryBytes,
      },
    }));

    const warnings = imported.report.filter((note) => note.level !== "refused");

    await recordHaAuditEvent(this.dbClient.db, {
      actorUserId: params.actorUserId,
      organizationId: params.organizationId,
      action: "workload.compose.import_preview",
      targetType: "node_pool",
      targetId: pool.id,
      requestContext: params.requestContext,
      details: {
        name: parsed.name,
        serviceKeys: services.map((s) => s.key),
        warningCount: warnings.length,
      },
    });

    return {
      accepted: true,
      nodePoolId: pool.id,
      name: parsed.name,
      services,
      warnings,
    };
  }

  async #resolveImageDigests(images: readonly string[]): Promise<Map<string, string>> {
    const digests = new Map<string, string>();
    if (
      images.length === 0 ||
      !isStackExecutor(this.dockerExecutor) ||
      !this.dockerExecutor.isRuntimeAvailable ||
      this.config.runtimeBackend === "disabled"
    ) {
      return digests;
    }

    const executor = this.dockerExecutor;
    const answers = await Promise.allSettled(
      images.map(async (image) => {
        const login = this.logins ? await this.logins.loginForImage(image) : null;
        return executor.resolveAppStackImage(
          login === null ? { image } : { image, registryAuth: login },
        );
      }),
    );

    answers.forEach((answer, index) => {
      const image = images[index];
      if (image === undefined) return;
      if (answer.status === "rejected") {
        if (isRegistryRefusal(answer.reason)) return;
        throw registryLookupFailed();
      }
      const { digest } = answer.value;
      if (answer.value.image === image && APP_STACK_DIGEST_PATTERN.test(digest)) {
        digests.set(image, digest);
      }
    });

    return digests;
  }
}
