import { Inject, Injectable, Optional } from "@nestjs/common";
import type {
  ExecutorHealthResponse,
  HostAgentHealthResponse,
  HostDaemonStatus,
} from "@hosting-panel/contracts";
import {
  asc,
  dockerResources,
  eq,
  hostAllocations,
  hosts,
  recordObservedStateReconciliationTransactional,
  serviceInstances,
  sites,
  upsertHostAgentHeartbeat,
  type DatabaseClient,
} from "@hosting-panel/database";
import type { DockerExecutorPort, PanelContainerStatus } from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "./control-plane-leader.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  HOST_AGENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";

export interface DriftReconcileSummary {
  readonly reconciledServices: number;
  readonly driftedServices: number;
  readonly newlyDriftedServices: number;
  readonly heartbeatsUpdated: number;
}

interface HealthCheckableExecutor extends DockerExecutorPort {
  checkHealth?: () => Promise<ExecutorHealthResponse>;
  pingEngine?: () => Promise<boolean>;
}

interface HealthCheckableHostAgent extends HostAgentPort {
  checkHealth?: () => Promise<HostAgentHealthResponse>;
}

const DEFAULT_DAEMON_VERSION = "0.2.0";

@Injectable()
export class DriftReconcilerService {
  #stopped = false;
  #timer: NodeJS.Timeout | null = null;
  #activeRunPromise: Promise<DriftReconcileSummary> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(HOST_AGENT_TOKEN) private readonly hostAgent: HostAgentPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
  ) {}

  public startBackgroundLoop(): void {
    const intervalMs = this.config.driftReconcileIntervalMs;
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) {
      return;
    }

    const ttlMs = loopLeaseTtlMs(intervalMs);
    this.#timer = setInterval(() => {
      if (this.#stopped) {
        return;
      }
      void runWithLeaderIfEnabled(
        this.leader,
        "loop:drift-reconciler",
        ttlMs,
        () => (this.#stopped ? undefined : this.reconcileAllOnce()),
      ).catch(() => undefined);
    }, intervalMs);
    this.#timer.unref();
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#activeRunPromise !== null) {
      await this.#activeRunPromise.catch(() => undefined);
    }
  }

  /**
   * Strictly observe-only drift reconciliation & daemon heartbeat poll (TH-10 / AC-F2-08).
   * NEVER restarts, stops, recreates, or mutates any container or host resource.
   */
  public async reconcileAllOnce(): Promise<DriftReconcileSummary> {
    if (this.#activeRunPromise !== null) {
      return this.#activeRunPromise;
    }

    const promise = this.#executeReconcilePass();
    this.#activeRunPromise = promise;
    try {
      return await promise;
    } finally {
      this.#activeRunPromise = null;
    }
  }

  async #executeReconcilePass(): Promise<DriftReconcileSummary> {
    if (this.config.runtimeBackend === "disabled") {
      return {
        reconciledServices: 0,
        driftedServices: 0,
        newlyDriftedServices: 0,
        heartbeatsUpdated: 0,
      };
    }

    const db = this.dbClient.db;
    let heartbeatsUpdated = 0;

    const allHosts = await db
      .select()
      .from(hosts)
      .orderBy(asc(hosts.id));

    type ProbedDaemonHealth = {
      readonly status: HostDaemonStatus;
      readonly version: string;
      readonly snapshot: Record<string, unknown>;
    };

    let cachedLocalExecutorHealth: ProbedDaemonHealth | null = null;
    let cachedLocalHostAgentHealth: ProbedDaemonHealth | null = null;
    const getLocalExecutorHealth = async (): Promise<ProbedDaemonHealth> => {
      cachedLocalExecutorHealth ??= await this.#probeDockerExecutorHealth(this.dockerExecutor);
      return cachedLocalExecutorHealth;
    };
    const getLocalHostAgentHealth = async (): Promise<ProbedDaemonHealth> => {
      cachedLocalHostAgentHealth ??= await this.#probeHostAgentHealth(this.hostAgent);
      return cachedLocalHostAgentHealth;
    };

    for (const host of allHosts) {
      if (this.#stopped) {
        break;
      }
      if (host.transportMode === "remote-outbound" && host.enrollmentStatus === "revoked") {
        continue;
      }

      const hostExecutor = this.nodeRouter
        ? await this.nodeRouter.getExecutorForHost(host.id).catch(() => null)
        : this.dockerExecutor;
      const hostAgent = this.nodeRouter
        ? await this.nodeRouter.getHostAgentForHost(host.id).catch(() => null)
        : this.hostAgent;

      if (hostExecutor?.isRuntimeAvailable) {
        const executorHealth =
          hostExecutor === this.dockerExecutor
            ? await getLocalExecutorHealth()
            : await this.#probeDockerExecutorHealth(hostExecutor);

        await upsertHostAgentHeartbeat(db, {
          hostId: host.id,
          component: "docker_executor",
          status: executorHealth.status,
          version: executorHealth.version,
          telemetrySnapshot: executorHealth.snapshot,
        });
        heartbeatsUpdated += 1;
      }

      if (hostAgent?.isRuntimeAvailable) {
        const hostAgentHealth =
          hostAgent === this.hostAgent
            ? await getLocalHostAgentHealth()
            : await this.#probeHostAgentHealth(hostAgent);

        let telemetrySnapshot: Record<string, unknown> = { ...hostAgentHealth.snapshot };
        try {
          const telemetry = await hostAgent.getHostTelemetry(host.id);
          if (telemetry) {
            telemetrySnapshot = {
              ...telemetrySnapshot,
              cpuUsagePercent: telemetry.cpuUsagePercent,
              memoryUsedBytes: telemetry.memoryUsedBytes,
              storageUsedBytes: telemetry.storageUsedBytes,
              dockerEngineReachable: Boolean(telemetry.dockerEngineReachable),
              ...(telemetry.disks ? { disks: telemetry.disks } : {}),
            };
          }
        } catch {
          // Keep probed daemon status if per-host telemetry is unavailable
        }

        await upsertHostAgentHeartbeat(db, {
          hostId: host.id,
          component: "host_agent",
          status: hostAgentHealth.status,
          version: hostAgentHealth.version,
          telemetrySnapshot,
        });
        heartbeatsUpdated += 1;
      }
    }

    const panelHost = allHosts.find((h) => h.transportMode === "local-uds") ?? allHosts[0];
    if (panelHost && !this.#stopped) {
      const panelExecutor = this.nodeRouter
        ? await this.nodeRouter.getExecutorForHost(panelHost.id).catch(() => null)
        : this.dockerExecutor;
      if (panelExecutor?.isRuntimeAvailable) {
        const panelExecutorHealth =
          panelExecutor === this.dockerExecutor
            ? await getLocalExecutorHealth()
            : await this.#probeDockerExecutorHealth(panelExecutor);
        await this.#storePanelContainers(panelHost.id, panelExecutor, panelExecutorHealth).catch(
          () => undefined,
        );
      }
    }

    let reconciledServices = 0;
    let driftedServices = 0;
    let newlyDriftedServices = 0;

    const svcs = await db
      .select({
        service: serviceInstances,
        hostId: hostAllocations.hostId,
      })
      .from(serviceInstances)
      .leftJoin(sites, eq(serviceInstances.siteId, sites.id))
      .leftJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .orderBy(asc(serviceInstances.id));

    if (svcs.length > 0) {
      const dockRows = await db.select().from(dockerResources);
      const dockerRefByServiceId = new Map<string, string>();
      for (const row of dockRows) {
        if (row.serviceInstanceId && row.resourceType === "container") {
          dockerRefByServiceId.set(row.serviceInstanceId, row.internalDockerRef);
        }
      }

      for (const row of svcs) {
        if (this.#stopped) {
          break;
        }
        const svc = row.service;
        const svcExecutor =
          this.nodeRouter && row.hostId
            ? await this.nodeRouter.getExecutorForHost(row.hostId).catch(() => null)
            : this.dockerExecutor;

        if (!svcExecutor?.isRuntimeAvailable) {
          continue;
        }

        let obs: Awaited<ReturnType<DockerExecutorPort["getObservedState"]>>;
        try {
          obs = await svcExecutor.getObservedState(svc.id);
        } catch {
          // Runtime unreachable; leave existing observed_states row untouched so staleness window applies
          continue;
        }

        // A deploy, restart or stop still runs in the executor: what it shows is half done, and for a service with no
        // container yet it is "missing", which is no drift. The row stays as it is until the call ends (#331).
        if (obs?.changing) {
          continue;
        }

        if (obs !== null) {
          const rawRestartCount = (obs as unknown as { restartCount?: unknown }).restartCount;
          const restartCount = typeof rawRestartCount === "number" ? rawRestartCount : 0;
          const result = await recordObservedStateReconciliationTransactional(db, {
            serviceInstanceId: svc.id,
            observedStatus: obs.observedStatus,
            observedRevisionHash: obs.observedRevisionHash ?? null,
            outOfBandModified: Boolean(obs.outOfBandModified),
            rawState: {
              restartCount,
            },
            observedAt: obs.observedAt ? new Date(obs.observedAt) : new Date(),
          });

          reconciledServices += 1;
          if (result.drift.driftStatus === "drifted") {
            driftedServices += 1;
          }
          if (result.newlyDrifted) {
            newlyDriftedServices += 1;
          }
        } else {
          const boundRef = dockerRefByServiceId.get(svc.id);
          const wasPreviouslyDeployedToRuntime =
            typeof boundRef === "string" &&
            boundRef.length > 0 &&
            !boundRef.startsWith("cnt_");

          if (wasPreviouslyDeployedToRuntime && svc.desiredStatus === "running") {
            const result = await recordObservedStateReconciliationTransactional(db, {
              serviceInstanceId: svc.id,
              observedStatus: "missing",
              observedRevisionHash: null,
              outOfBandModified: true,
              rawState: {
                missingContainer: true,
              },
              observedAt: new Date(),
            });

            reconciledServices += 1;
            if (result.drift.driftStatus === "drifted") {
              driftedServices += 1;
            }
            if (result.newlyDrifted) {
              newlyDriftedServices += 1;
            }
          }
        }
      }
    }

    return {
      reconciledServices,
      driftedServices,
      newlyDriftedServices,
      heartbeatsUpdated,
    };
  }

  /** Stores the five panel containers, or that the executor could not list them. */
  async #storePanelContainers(
    hostId: string,
    executor: DockerExecutorPort,
    executorHealth: { readonly status: HostDaemonStatus; readonly version: string },
  ): Promise<void> {
    let containers: readonly PanelContainerStatus[] | null = null;
    if (executorHealth.status === "online") {
      containers = await executor.getPanelContainers().catch(() => null);
    }
    await upsertHostAgentHeartbeat(this.dbClient.db, {
      hostId,
      component: "panel_containers",
      status: containers ? "online" : "offline",
      version: executorHealth.version,
      telemetrySnapshot: containers ? { containers } : {},
    });
  }

  async #probeDockerExecutorHealth(executor: DockerExecutorPort): Promise<{
    readonly status: HostDaemonStatus;
    readonly version: string;
    readonly snapshot: Record<string, unknown>;
  }> {
    if (!executor.isRuntimeAvailable) {
      return { status: "offline", version: DEFAULT_DAEMON_VERSION, snapshot: {} };
    }

    const checkable = executor as HealthCheckableExecutor;
    try {
      if (typeof checkable.checkHealth === "function") {
        const health = await checkable.checkHealth();
        return {
          status: health.status,
          version: health.version,
          snapshot: {
            dockerEngineReachable: health.dockerEngineReachable,
            runtimeBackend: health.runtimeBackend,
          },
        };
      }
      if (typeof checkable.pingEngine === "function") {
        const reachable = await checkable.pingEngine();
        return {
          status: reachable ? "online" : "degraded",
          version: DEFAULT_DAEMON_VERSION,
          snapshot: {
            dockerEngineReachable: reachable,
            runtimeBackend: this.config.runtimeBackend,
          },
        };
      }
      return {
        status: "online",
        version: DEFAULT_DAEMON_VERSION,
        snapshot: { runtimeBackend: this.config.runtimeBackend },
      };
    } catch {
      return { status: "offline", version: DEFAULT_DAEMON_VERSION, snapshot: {} };
    }
  }

  async #probeHostAgentHealth(hostAgent: HostAgentPort): Promise<{
    readonly status: HostDaemonStatus;
    readonly version: string;
    readonly snapshot: Record<string, unknown>;
  }> {
    if (!hostAgent.isRuntimeAvailable) {
      return { status: "offline", version: DEFAULT_DAEMON_VERSION, snapshot: {} };
    }

    const checkable = hostAgent as HealthCheckableHostAgent;
    try {
      if (typeof checkable.checkHealth === "function") {
        const health = await checkable.checkHealth();
        return {
          status: health.status,
          version: health.version,
          snapshot: { runtimeBackend: health.runtimeBackend },
        };
      }
      return {
        status: "online",
        version: DEFAULT_DAEMON_VERSION,
        snapshot: { runtimeBackend: this.config.runtimeBackend },
      };
    } catch {
      return { status: "offline", version: DEFAULT_DAEMON_VERSION, snapshot: {} };
    }
  }
}
