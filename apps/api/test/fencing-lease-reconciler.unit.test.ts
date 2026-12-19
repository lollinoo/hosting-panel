import {
  appStackComponents,
  appStacks,
  appTemplates,
  appTemplateVersions,
  clusters,
  createDatabaseClient,
  dockerResources,
  hostAllocations,
  hosts,
  organizations,
  platformInstallations,
  serviceInstances,
  serviceTemplates,
  sites,
  workloadReplicas,
  type DatabaseClient,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FENCING_LEASE_RENEW_INTERVAL_MS,
  DEFAULT_FENCING_LEASE_TTL_MS,
  FencingLeaseReconcilerService,
} from "../src/ha/fencing-lease-reconciler.service.js";
import {
  TunnelDockerExecutorAdapter,
  type NodeRouterService,
} from "../src/nodes/node-router.service.js";
import type { NodeTunnelHubService } from "../src/nodes/node-tunnel-hub.service.js";
import type { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";

function codedError(code: string, message = code): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("FencingLeaseReconcilerService & TunnelDockerExecutorAdapter fencing RPCs", () => {
  let dbClient: DatabaseClient;
  const db = () => dbClient.db;

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();

    await db().insert(platformInstallations).values({ id: "pin_flr", name: "FLR Test" });
    await db().insert(clusters).values({ id: "cls_flr", name: "FLR Cluster", slug: "flr-cluster" });
    await db().insert(organizations).values({
      id: "org_flr",
      platformInstallationId: "pin_flr",
      name: "FLR Org",
      slug: "flr-org",
    });
    await db().insert(serviceTemplates).values({
      id: "tpl_flr_wp",
      name: "WordPress",
      slug: "flr-wordpress",
      category: "web",
      defaultImage: "wordpress:php8.2-apache",
    });
    await db().insert(appTemplates).values({
      id: "atpl_flr",
      slug: "flr-app",
      name: "FLR App",
      category: "web",
    });
    await db().insert(appTemplateVersions).values({
      id: "atplv_flr_1",
      templateId: "atpl_flr",
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "a".repeat(64),
    });

    await db().insert(hosts).values([
      {
        id: "hst_flr_local",
        platformInstallationId: "pin_flr",
        clusterId: "cls_flr",
        name: "flr-local",
        hostname: "flr-local.test",
        ipv4Address: "203.0.113.10",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "local-uds",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_flr_remote_on",
        platformInstallationId: "pin_flr",
        clusterId: "cls_flr",
        name: "flr-remote-on",
        hostname: "flr-remote-on.test",
        ipv4Address: "203.0.113.11",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_flr_remote_off",
        platformInstallationId: "pin_flr",
        clusterId: "cls_flr",
        name: "flr-remote-off",
        hostname: "flr-remote-off.test",
        ipv4Address: "203.0.113.12",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_flr_offline",
        platformInstallationId: "pin_flr",
        clusterId: "cls_flr",
        name: "flr-offline",
        hostname: "flr-offline.test",
        ipv4Address: "203.0.113.13",
        status: "offline",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);
    await db().insert(hostAllocations).values([
      { id: "hal_flr_local", hostId: "hst_flr_local", organizationId: "org_flr", status: "active" },
      { id: "hal_flr_remote_on", hostId: "hst_flr_remote_on", organizationId: "org_flr", status: "active" },
      { id: "hal_flr_remote_off", hostId: "hst_flr_remote_off", organizationId: "org_flr", status: "active" },
      { id: "hal_flr_offline", hostId: "hst_flr_offline", organizationId: "org_flr", status: "active" },
    ]);
  });

  beforeEach(async () => {
    await db().delete(workloadReplicas);
    await db().delete(appStackComponents);
    await db().delete(appStacks);
    await db().delete(dockerResources);
    await db().delete(serviceInstances);
    await db().delete(sites);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  async function seedSite(input: {
    id: string;
    hostAllocationId: string;
    haTier?: "single" | "warm-failover";
    status?: "ready" | "degraded" | "maintenance" | "stopped";
    fencingEpoch?: number;
    serviceDesiredStatus?: "running" | "stopped";
    dockerRef?: string | null;
    olderDockerRef?: string | null;
  }): Promise<void> {
    await db().insert(sites).values({
      id: input.id,
      organizationId: "org_flr",
      hostAllocationId: input.hostAllocationId,
      name: input.id,
      slug: input.id.replaceAll("_", "-"),
      status: input.status ?? "ready",
      haTier: input.haTier ?? "warm-failover",
      fencingEpoch: input.fencingEpoch ?? 1,
    });
    const svcId = `svc_${input.id}`;
    await db().insert(serviceInstances).values({
      id: svcId,
      siteId: input.id,
      organizationId: "org_flr",
      serviceTemplateId: "tpl_flr_wp",
      name: "wordpress",
      desiredStatus: input.serviceDesiredStatus ?? "running",
    });
    if (input.olderDockerRef) {
      await db().insert(dockerResources).values({
        id: `dres_${input.id}_old`,
        siteId: input.id,
        serviceInstanceId: svcId,
        internalDockerRef: input.olderDockerRef,
        resourceType: "container",
        status: "stopped",
        updatedAt: new Date("2026-12-19T10:00:00.000Z"),
      });
    }
    if (input.dockerRef) {
      await db().insert(dockerResources).values({
        id: `dres_${input.id}_new`,
        siteId: input.id,
        serviceInstanceId: svcId,
        internalDockerRef: input.dockerRef,
        resourceType: "container",
        status: "running",
        updatedAt: new Date("2026-12-19T11:00:00.000Z"),
      });
    }
  }

  it("registers on NOT_FOUND using canonical service container names (ignoring volatile docker ref), renews on subsequent ticks, and reconciles app_stacks", async () => {
    expect(DEFAULT_FENCING_LEASE_TTL_MS).toBe(45_000);
    await seedSite({
      id: "sit_ref",
      hostAllocationId: "hal_flr_local",
      fencingEpoch: 3,
      olderDockerRef: "old_container_ref",
      dockerRef: "latest_container_ref",
    });
    await seedSite({
      id: "sit_fallback",
      hostAllocationId: "hal_flr_remote_on",
      fencingEpoch: 2,
      dockerRef: null,
    });

    await db().insert(appStacks).values([
      {
        id: "stk_flr_wf",
        organizationId: "org_flr",
        hostAllocationId: "hal_flr_local",
        templateId: "atpl_flr",
        templateVersionId: "atplv_flr_1",
        name: "wf-stack",
        status: "running",
        haTier: "warm-failover",
        fencingEpoch: 4,
      },
      {
        id: "stk_flr_nocomp",
        organizationId: "org_flr",
        hostAllocationId: "hal_flr_local",
        templateId: "atpl_flr",
        templateVersionId: "atplv_flr_1",
        name: "nocomp-stack",
        status: "running",
        haTier: "warm-failover",
        fencingEpoch: 1,
      },
    ]);
    await db().insert(appStackComponents).values({
      stackId: "stk_flr_wf",
      organizationId: "org_flr",
      componentKey: "web",
    });
    await db().insert(workloadReplicas).values([
      {
        id: "wrep_flr_wf",
        stackId: "stk_flr_wf",
        organizationId: "org_flr",
        hostId: "hst_flr_local",
        replicaIndex: 0,
        role: "primary",
        status: "running",
        fencingEpoch: 2,
      },
      {
        id: "wrep_flr_nocomp",
        stackId: "stk_flr_nocomp",
        organizationId: "org_flr",
        hostId: "hst_flr_local",
        replicaIndex: 0,
        role: "primary",
        status: "running",
        fencingEpoch: 1,
      },
    ]);

    const registered = new Map<string, number>();
    const makeExecutor = (hostId: string): DockerExecutorPort =>
      ({
        isRuntimeAvailable: true,
        renewFencingLease: vi.fn(async (req: { workloadId: string; fencingEpoch: number; leaseTtlMs: number }) => {
          const leaseKey = `${hostId}:${req.workloadId}`;
          if (!registered.has(leaseKey)) {
            throw codedError("NOT_FOUND", "Workload lease not found");
          }
          return { fenced: false as const, leaseExpiresAtMs: Date.now() + req.leaseTtlMs };
        }),
        registerFencingLease: vi.fn(
          async (req: {
            workloadId: string;
            replicaId: string;
            containerNames: readonly string[];
            fencingEpoch: number;
            leaseTtlMs: number;
          }) => {
            registered.set(`${hostId}:${req.workloadId}`, req.fencingEpoch);
            return {
              ...req,
              leaseExpiresAtMs: Date.now() + req.leaseTtlMs,
              status: "active" as const,
            };
          },
        ),
      }) as unknown as DockerExecutorPort;

    const executors = new Map<string, DockerExecutorPort>([
      ["hst_flr_local", makeExecutor("hst_flr_local")],
      ["hst_flr_remote_on", makeExecutor("hst_flr_remote_on")],
    ]);
    const nodeRouter = {
      isTunnelConnected: vi.fn((hostId: string) => hostId === "hst_flr_remote_on"),
      resolveHostExecutor: vi.fn(async (hostId: string) => ({
        hostId,
        isRemote: hostId !== "hst_flr_local",
        executor: executors.get(hostId)!,
      })),
    } as unknown as NodeRouterService;

    const reconciler = new FencingLeaseReconcilerService(
      dbClient,
      executors.get("hst_flr_local")!,
      nodeRouter,
    );

    const firstTick = await reconciler.tick();
    expect(firstTick).toEqual({ renewed: 0, registered: 3, fenced: 0, skipped: 0 });

    expect(executors.get("hst_flr_local")!.registerFencingLease).toHaveBeenCalledWith({
      workloadId: "site:sit_ref",
      replicaId: "site:sit_ref:hst_flr_local",
      containerNames: ["hp_svc_svc_sit_ref"],
      fencingEpoch: 3,
      leaseTtlMs: DEFAULT_FENCING_LEASE_TTL_MS,
    });
    expect(executors.get("hst_flr_remote_on")!.registerFencingLease).toHaveBeenCalledWith({
      workloadId: "site:sit_fallback",
      replicaId: "site:sit_fallback:hst_flr_remote_on",
      containerNames: ["hp_svc_svc_sit_fallback"],
      fencingEpoch: 2,
      leaseTtlMs: DEFAULT_FENCING_LEASE_TTL_MS,
    });
    expect(executors.get("hst_flr_local")!.registerFencingLease).toHaveBeenCalledWith({
      workloadId: "stack:stk_flr_wf",
      replicaId: "stack:stk_flr_wf:wrep_flr_wf",
      containerNames: ["hp_app_stk_flr_wf_web"],
      fencingEpoch: 4,
      leaseTtlMs: DEFAULT_FENCING_LEASE_TTL_MS,
    });

    const secondTick = await reconciler.tick();
    expect(secondTick).toEqual({ renewed: 3, registered: 0, fenced: 0, skipped: 0 });
  });

  it("skips disconnected remote hosts, single sites, maintenance/stopped sites, and offline hosts", async () => {
    await seedSite({
      id: "sit_disconnected",
      hostAllocationId: "hal_flr_remote_off",
      haTier: "warm-failover",
      dockerRef: "ctr_disconnected",
    });
    await seedSite({
      id: "sit_single",
      hostAllocationId: "hal_flr_local",
      haTier: "single",
      dockerRef: "ctr_single",
    });
    await seedSite({
      id: "sit_maintenance",
      hostAllocationId: "hal_flr_local",
      status: "maintenance",
      dockerRef: "ctr_maint",
    });
    await seedSite({
      id: "sit_stopped_svc",
      hostAllocationId: "hal_flr_local",
      serviceDesiredStatus: "stopped",
      dockerRef: "ctr_stopped",
    });
    await seedSite({
      id: "sit_offline_host",
      hostAllocationId: "hal_flr_offline",
      dockerRef: "ctr_offline",
    });

    const renewFencingLease = vi.fn();
    const registerFencingLease = vi.fn();
    const localExecutor = {
      isRuntimeAvailable: true,
      renewFencingLease,
      registerFencingLease,
    } as unknown as DockerExecutorPort;
    const isTunnelConnected = vi.fn(() => false);
    const resolveHostExecutor = vi.fn(async (hostId: string) => ({
      hostId,
      isRemote: true,
      executor: localExecutor,
    }));
    const nodeRouter = { isTunnelConnected, resolveHostExecutor } as unknown as NodeRouterService;

    const reconciler = new FencingLeaseReconcilerService(dbClient, localExecutor, nodeRouter);
    const result = await reconciler.tick();

    expect(result).toEqual({ renewed: 0, registered: 0, fenced: 0, skipped: 1 });
    expect(isTunnelConnected).toHaveBeenCalledWith("hst_flr_remote_off", "docker-executor");
    expect(resolveHostExecutor).not.toHaveBeenCalled();
    expect(renewFencingLease).not.toHaveBeenCalled();
    expect(registerFencingLease).not.toHaveBeenCalled();
  });

  it("handles fenced: true, STALE_FENCING_EPOCH, and transient RPC errors without throwing or overwriting epochs", async () => {
    await seedSite({ id: "sit_fenced", hostAllocationId: "hal_flr_local", fencingEpoch: 5 });
    await seedSite({ id: "sit_stale_renew", hostAllocationId: "hal_flr_local", fencingEpoch: 2 });
    await seedSite({ id: "sit_stale_reg", hostAllocationId: "hal_flr_local", fencingEpoch: 2 });
    await seedSite({ id: "sit_transient", hostAllocationId: "hal_flr_local", fencingEpoch: 2 });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const registerFencingLease = vi.fn(async (req: { workloadId: string }) => {
        if (req.workloadId === "site:sit_stale_reg") {
          throw codedError("STALE_FENCING_EPOCH");
        }
        throw new Error("unexpected register call");
      });
      const renewFencingLease = vi.fn(async (req: { workloadId: string }) => {
        if (req.workloadId === "site:sit_fenced") {
          return { fenced: true as const, reason: "superseded_epoch" as const };
        }
        if (req.workloadId === "site:sit_stale_renew") {
          throw codedError("STALE_FENCING_EPOCH");
        }
        if (req.workloadId === "site:sit_stale_reg") {
          throw codedError("NOT_FOUND");
        }
        throw codedError("OPERATION_AMBIGUOUS");
      });
      const executor = {
        isRuntimeAvailable: true,
        renewFencingLease,
        registerFencingLease,
      } as unknown as DockerExecutorPort;

      const reconciler = new FencingLeaseReconcilerService(dbClient, executor);
      const result = await reconciler.tick();

      expect(result).toEqual({ renewed: 0, registered: 0, fenced: 3, skipped: 1 });
      expect(registerFencingLease).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(3);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("manages startBackgroundLoop / stop lifecycle cleanly with leader election", async () => {
    expect(DEFAULT_FENCING_LEASE_RENEW_INTERVAL_MS).toBe(15_000);
    await seedSite({ id: "sit_loop", hostAllocationId: "hal_flr_local", dockerRef: "ctr_loop" });

    const executor = {
      isRuntimeAvailable: true,
      renewFencingLease: vi.fn(async () => ({
        fenced: false as const,
        leaseExpiresAtMs: Date.now() + 45_000,
      })),
      registerFencingLease: vi.fn(),
    } as unknown as DockerExecutorPort;

    const runIfLeader = vi.fn(
      async <T>(_leaseKey: string, _ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> =>
        fn(),
    );
    const leader = { isEnabled: () => true, runIfLeader } as unknown as ControlPlaneLeaderService;

    const reconciler = new FencingLeaseReconcilerService(dbClient, executor, undefined, leader);
    reconciler.startBackgroundLoop(60_000);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await reconciler.stop();

    expect(runIfLeader).toHaveBeenCalledWith(
      "loop:fencing-lease-reconciler",
      expect.any(Number),
      expect.any(Function),
    );
    expect(executor.renewFencingLease).toHaveBeenCalledTimes(1);

    const afterStop = await reconciler.tick();
    expect(afterStop).toEqual({ renewed: 0, registered: 0, fenced: 0, skipped: 0 });
    reconciler.startBackgroundLoop(10);
    await reconciler.onModuleDestroy();
    expect(runIfLeader).toHaveBeenCalledTimes(1);
  });

  it("routes all four fencing lease RPCs on TunnelDockerExecutorAdapter and validates workloadId", async () => {
    const invokeRpc = vi.fn(async (input: { method: string; pathWithQuery: string }) => {
      if (input.method === "POST" && input.pathWithQuery === "/v1/fencing/leases") {
        return {
          statusCode: 200,
          headers: {},
          bodyBuffer: Buffer.from(
            JSON.stringify({
              data: {
                workloadId: "site:sit_1",
                replicaId: "site:sit_1:hst_1",
                containerNames: ["hp_svc_1"],
                fencingEpoch: 2,
                leaseExpiresAtMs: 123456,
                status: "active",
              },
            }),
          ),
        };
      }
      if (input.method === "POST" && input.pathWithQuery === "/v1/fencing/leases/site%3Asit_1/renew") {
        return {
          statusCode: 200,
          headers: {},
          bodyBuffer: Buffer.from(JSON.stringify({ data: { fenced: false, leaseExpiresAtMs: 223456 } })),
        };
      }
      if (input.method === "DELETE" && input.pathWithQuery === "/v1/fencing/leases/site%3Asit_1") {
        return {
          statusCode: 200,
          headers: {},
          bodyBuffer: Buffer.from(JSON.stringify({ data: { released: true } })),
        };
      }
      return {
        statusCode: 200,
        headers: {},
        bodyBuffer: Buffer.from(JSON.stringify({ data: { leases: [] } })),
      };
    });

    const adapter = new TunnelDockerExecutorAdapter("hst_1", {
      isConnected: () => true,
      invokeRpc,
    } as unknown as NodeTunnelHubService);

    await expect(
      adapter.registerFencingLease({
        workloadId: "site:sit_1",
        replicaId: "site:sit_1:hst_1",
        containerNames: ["hp_svc_1"],
        fencingEpoch: 2,
        leaseTtlMs: 45_000,
      }),
    ).resolves.toMatchObject({ workloadId: "site:sit_1", status: "active" });

    await expect(
      adapter.renewFencingLease({ workloadId: "site:sit_1", fencingEpoch: 2, leaseTtlMs: 45_000 }),
    ).resolves.toEqual({ fenced: false, leaseExpiresAtMs: 223456 });

    await expect(adapter.releaseFencingLease("site:sit_1")).resolves.toEqual({ released: true });
    await expect(adapter.listFencingLeases()).resolves.toEqual({ leases: [] });
    expect(invokeRpc).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "GET",
        pathWithQuery: "/v1/fencing/leases",
        readOnly: true,
        timeoutMs: 10_000,
      }),
    );

    await expect(adapter.releaseFencingLease("site/bad")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
