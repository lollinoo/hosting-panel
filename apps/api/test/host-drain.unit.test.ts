import { createHash, randomUUID } from "node:crypto";
import { PLATFORM_OPS_ORG_ID, WORDPRESS_SITE_TYPE } from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  and,
  auditEvents,
  clusters,
  createDatabaseClient,
  createSiteTransactional,
  enqueueOperationTransactional,
  ensureWordpressTemplate,
  eq,
  faultDomains,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertS3Target,
  nodePools,
  operations,
  operationSteps,
  organizations,
  platformInstallations,
  replaceSiteReplicas,
  sites,
  transitionOperation,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { EdgeDnsReconcilerService } from "../src/dns/edge-dns-reconciler.service.js";
import type { EdgeRouteReconcilerService } from "../src/edge/edge-route-reconciler.service.js";
import { HostDrainApplier } from "../src/nodes/host-drain-applier.js";
import {
  HOST_DRAIN_STEP_DEFS,
  HostDrainService,
  type HostDrainOutboxPayload,
} from "../src/nodes/host-drain.service.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import type { SiteHaService } from "../src/sites/site-ha.service.js";

const MASTER_KEY = Buffer.alloc(32, 71);
const S3_CANARY_SECRET = "canary-host-drain-s3-secret-DO-NOT-LEAK-99";

function testHash(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

async function expectControlPlaneError(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedReason?: string,
): Promise<ControlPlaneError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ControlPlaneError);
    const cpErr = err as ControlPlaneError;
    expect(cpErr.code).toBe(expectedCode);
    if (expectedReason !== undefined) {
      expect(cpErr.details.some((d) => d.reason === expectedReason)).toBe(true);
    }
    return cpErr;
  }
  throw new Error(`Expected ControlPlaneError(${expectedCode}${expectedReason ? `, ${expectedReason}` : ""})`);
}

describe("HostDrainService & HostDrainApplier", () => {
  let dbClient: DatabaseClient;
  let installationId: string;
  let orgId: string;
  let otherOrgId: string;
  let actorId: string;
  let fdAId: string;
  let fdBId: string;
  let fdSameId: string;
  let fdS3Id: string;
  let poolId: string;
  let sourceHostId: string;
  let peerSameFdHostId: string;
  let peerDistinctFdHostId: string;
  let sourceAllocId: string;
  let s3TargetId: string;

  let tunnelState: Record<string, boolean>;
  let nodeRouterMock: NodeRouterService;
  let edgeRouteReconcilerMock: EdgeRouteReconcilerService;
  let edgeDnsReconcilerMock: EdgeDnsReconcilerService;
  let reconcileRouteSpy: ReturnType<typeof vi.fn>;
  let reconcileDnsSpy: ReturnType<typeof vi.fn>;
  let drainService: HostDrainService;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const db = dbClient.db;
    await ensureWordpressTemplate(db);

    installationId = `inst_${randomUUID().replace(/-/g, "")}`;
    orgId = `org_${randomUUID().replace(/-/g, "")}`;
    otherOrgId = `org_${randomUUID().replace(/-/g, "")}`;
    actorId = `usr_${randomUUID().replace(/-/g, "")}`;
    fdAId = DEFAULT_FAULT_DOMAIN_ID;
    fdBId = `fd_${randomUUID().replace(/-/g, "")}`;
    fdSameId = fdAId;
    fdS3Id = `fd_${randomUUID().replace(/-/g, "")}`;
    poolId = `pool_${randomUUID().replace(/-/g, "")}`;
    sourceHostId = `host_${randomUUID().replace(/-/g, "")}`;
    peerSameFdHostId = `host_${randomUUID().replace(/-/g, "")}`;
    peerDistinctFdHostId = `host_${randomUUID().replace(/-/g, "")}`;

    await db.insert(platformInstallations).values({
      id: installationId,
      name: "Host Drain Unit Test",
      specVersion: "HCP-SPEC-002",
      phase: "phase-2",
    });

    await db.insert(users).values({
      id: actorId,
      email: "drain-admin@example.test",
      name: "Drain Admin",
      platformRole: "infrastructure_admin",
    });

    await db.insert(organizations).values([
      {
        id: orgId,
        platformInstallationId: installationId,
        name: "Acme Org",
        slug: "acme-org",
        status: "active",
      },
      {
        id: otherOrgId,
        platformInstallationId: installationId,
        name: "Other Org",
        slug: "other-org",
        status: "active",
      },
      {
        id: PLATFORM_OPS_ORG_ID,
        platformInstallationId: installationId,
        name: "Platform Infrastructure Operations",
        slug: "platform-ops",
        status: "active",
      },
    ]);

    await db.insert(faultDomains).values([
      {
        id: fdBId,
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Zone B",
        slug: "zone-b",
        providerLabel: "self-hosted",
      },
      {
        id: fdS3Id,
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Object Storage Zone",
        slug: "zone-s3",
        providerLabel: "s3",
      },
    ]);

    await db.insert(nodePools).values({
      id: poolId,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Dedicated Drain Pool",
      slug: "dedicated-drain-pool",
      isolationPolicy: "dedicated",
      status: "active",
    });

    await db.insert(hosts).values([
      {
        id: sourceHostId,
        platformInstallationId: installationId,
        name: "Worker A",
        hostname: "worker-a.drain.test",
        ipv4Address: "10.1.0.10",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdAId,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
      {
        id: peerSameFdHostId,
        platformInstallationId: installationId,
        name: "Worker A2",
        hostname: "worker-a2.drain.test",
        ipv4Address: "10.1.0.11",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdSameId,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
      {
        id: peerDistinctFdHostId,
        platformInstallationId: installationId,
        name: "Worker B",
        hostname: "worker-b.drain.test",
        ipv4Address: "10.1.0.12",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdBId,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
    ]);

    const { allocation } = await allocateHostTransactional(db, {
      hostId: sourceHostId,
      organizationId: orgId,
      hostingMode: "dedicated",
      actorId,
    });
    sourceAllocId = allocation.id;

    const s3 = await insertS3Target(db, MASTER_KEY, {
      name: "Offsite S3",
      endpoint: "https://s3.drain.test",
      region: "eu-central-1",
      bucket: "drain-bucket",
      prefix: "sites",
      accessKeyId: "AKIADRAIN001",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: true,
      faultDomainId: fdS3Id,
      actorId,
    });
    s3TargetId = s3.id;

    tunnelState = {
      [sourceHostId]: true,
      [peerSameFdHostId]: true,
      [peerDistinctFdHostId]: true,
    };

    nodeRouterMock = {
      isTunnelConnected: (hostId: string) => tunnelState[hostId] ?? false,
    } as unknown as NodeRouterService;

    reconcileRouteSpy = vi.fn().mockResolvedValue(null);
    reconcileDnsSpy = vi.fn().mockResolvedValue({});
    edgeRouteReconcilerMock = {
      reconcileHost: reconcileRouteSpy,
    } as unknown as EdgeRouteReconcilerService;
    edgeDnsReconcilerMock = {
      reconcileHost: reconcileDnsSpy,
    } as unknown as EdgeDnsReconcilerService;

    drainService = new HostDrainService(
      dbClient,
      nodeRouterMock,
      edgeRouteReconcilerMock,
      edgeDnsReconcilerMock,
    );
  });

  afterEach(async () => {
    await dbClient.close();
  });

  async function seedSite(slug: string, options?: { nodePoolId?: string | null; warmTargetId?: string | null }) {
    const created = await createSiteTransactional(dbClient.db, {
      organizationId: orgId,
      hostAllocationId: sourceAllocId,
      name: `Site ${slug}`,
      slug,
      initialDomain: `${slug}.drain.test`,
      initialDomainStatus: "active",
      status: "ready",
      phpVersion: "8.3",
      siteType: WORDPRESS_SITE_TYPE.key,
      actorId,
    });
    const nextNodePoolId = options?.nodePoolId === undefined ? poolId : options.nodePoolId;
    await dbClient.db
      .update(sites)
      .set({
        nodePoolId: nextNodePoolId,
        warmFailoverTargetId: options?.warmTargetId ?? null,
      })
      .where(eq(sites.id, created.site.id));
    return created.site.id;
  }

  async function startDrainOp(rawInput: unknown, idempotencyKey: string) {
    const accepted = await drainService.enqueueDrain(sourceHostId, rawInput, actorId, idempotencyKey);
    await transitionOperation(dbClient.db, accepted.operationId, "processing");
    const payload: HostDrainOutboxPayload = {
      hostId: sourceHostId,
      targetHostId: (rawInput as { targetHostId?: string } | undefined)?.targetHostId ?? null,
      backupTargetId: (rawInput as { backupTargetId?: string } | undefined)?.backupTargetId ?? null,
      actorId,
    };
    return { accepted, payload };
  }

  async function simulateChildMoveOp(
    siteId: string,
    targetHostId: string,
    childIdempotencyKey: string,
    outcome: "succeeded" | "failed",
  ): Promise<string> {
    const db = dbClient.db;
    const enqueued = await enqueueOperationTransactional(db as unknown as HostingPanelDatabase, {
      organizationId: orgId,
      kind: "site.move",
      resourceType: "site",
      resourceId: siteId,
      targetHostId,
      lockKey: `site:${siteId}`,
      idempotencyKey: childIdempotencyKey,
      requestHash: testHash(childIdempotencyKey),
    });

    await transitionOperation(db, enqueued.operation.id, "processing");
    if (outcome === "succeeded") {
      const existingAllocs = await db
        .select()
        .from(hostAllocations)
        .where(
          and(
            eq(hostAllocations.hostId, targetHostId),
            eq(hostAllocations.organizationId, orgId),
            eq(hostAllocations.status, "active"),
          ),
        )
        .limit(1);
      const allocId =
        existingAllocs[0]?.id ??
        (
          await allocateHostTransactional(db, {
            hostId: targetHostId,
            organizationId: orgId,
            hostingMode: "dedicated",
            actorId,
          })
        ).allocation.id;
      await db
        .update(sites)
        .set({ hostAllocationId: allocId, status: "ready", updatedAt: new Date() })
        .where(eq(sites.id, siteId));
      await transitionOperation(db, enqueued.operation.id, "reconciling");
      await transitionOperation(db, enqueued.operation.id, "succeeded");
    } else {
      await transitionOperation(db, enqueued.operation.id, "failed", {
        errorCode: "INTERNAL_ERROR",
        errorMessage: "Simulated move failure",
      });
    }
    return enqueued.operation.id;
  }

  describe("HostDrainService.enqueueDrain", () => {
    it("transitions host to draining, triggers Edge route & DNS reconcilers, replays idempotently, and conflicts on payload mismatch", async () => {
      await seedSite("alpha");

      const first = await drainService.enqueueDrain(
        sourceHostId,
        { targetHostId: peerDistinctFdHostId, backupTargetId: s3TargetId },
        actorId,
        "idem-drain-1",
      );
      expect(first).toEqual({
        operationId: expect.any(String),
        status: "queued",
        hostId: sourceHostId,
        hostedSiteCount: 1,
      });

      const [updatedHost] = await dbClient.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, sourceHostId))
        .limit(1);
      expect(updatedHost?.status).toBe("draining");
      expect(reconcileRouteSpy).toHaveBeenCalledWith(sourceHostId);
      expect(reconcileDnsSpy).toHaveBeenCalledWith(sourceHostId);

      const [queuedAudit] = await dbClient.db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetId, sourceHostId),
            eq(auditEvents.action, "host.drain.queued"),
          ),
        )
        .limit(1);
      expect(queuedAudit).toBeDefined();
      expect(queuedAudit?.details).toMatchObject({
        hostId: sourceHostId,
        targetHostId: peerDistinctFdHostId,
        backupTargetId: s3TargetId,
        hostedSiteCount: 1,
      });

      // Disconnect tunnel and replay: idempotency replay runs before live checks.
      tunnelState[sourceHostId] = false;
      reconcileRouteSpy.mockClear();
      reconcileDnsSpy.mockClear();

      const replay = await drainService.enqueueDrain(
        sourceHostId,
        { targetHostId: peerDistinctFdHostId, backupTargetId: s3TargetId },
        actorId,
        "idem-drain-1",
      );
      expect(replay.operationId).toBe(first.operationId);
      expect(reconcileRouteSpy).not.toHaveBeenCalled();
      expect(reconcileDnsSpy).not.toHaveBeenCalled();

      await expectControlPlaneError(
        drainService.enqueueDrain(
          sourceHostId,
          { targetHostId: peerSameFdHostId, backupTargetId: s3TargetId },
          actorId,
          "idem-drain-1",
        ),
        "IDEMPOTENCY_CONFLICT",
      );
    });

    it("rejects same-host target, offline host, missing S3, and missing healthy peer when sites exist", async () => {
      await seedSite("beta");

      await expectControlPlaneError(
        drainService.enqueueDrain(
          sourceHostId,
          { targetHostId: sourceHostId },
          actorId,
          "idem-same-host",
        ),
        "VALIDATION_ERROR",
        "same_host",
      );

      // Missing S3 when explicit target is local-only or non-existent
      const localTarget = await insertLocalTarget(dbClient.db, {
        name: "Local Only",
        customerSelectable: false,
        faultDomainId: fdS3Id,
        actorId,
      });
      await expectControlPlaneError(
        drainService.enqueueDrain(
          sourceHostId,
          { backupTargetId: localTarget.id },
          actorId,
          "idem-local-target",
        ),
        "VALIDATION_ERROR",
        "site_move_requires_s3",
      );

      // Tunnel offline on source host when sites exist
      tunnelState[sourceHostId] = false;
      await expectControlPlaneError(
        drainService.enqueueDrain(sourceHostId, {}, actorId, "idem-src-offline"),
        "NODE_TUNNEL_OFFLINE",
      );
      tunnelState[sourceHostId] = true;

      // No healthy connected peer available
      tunnelState[peerSameFdHostId] = false;
      tunnelState[peerDistinctFdHostId] = false;
      await expectControlPlaneError(
        drainService.enqueueDrain(sourceHostId, {}, actorId, "idem-no-peer"),
        "VALIDATION_ERROR",
        "no_drain_target_available",
      );
      tunnelState[peerSameFdHostId] = true;
      tunnelState[peerDistinctFdHostId] = true;

      // Offline host cannot be drained
      await dbClient.db
        .update(hosts)
        .set({ status: "offline" })
        .where(eq(hosts.id, sourceHostId));
      await expectControlPlaneError(
        drainService.enqueueDrain(sourceHostId, {}, actorId, "idem-offline-host"),
        "VALIDATION_ERROR",
        "host_not_drainable",
      );
    });

    it("allows draining a host with 0 hosted sites even without peers or S3 targets", async () => {
      tunnelState[peerSameFdHostId] = false;
      tunnelState[peerDistinctFdHostId] = false;
      await dbClient.db
        .update(hosts)
        .set({ status: "offline" })
        .where(eq(hosts.id, peerSameFdHostId));
      await dbClient.db
        .update(hosts)
        .set({ status: "offline" })
        .where(eq(hosts.id, peerDistinctFdHostId));

      const accepted = await drainService.enqueueDrain(
        sourceHostId,
        {},
        actorId,
        "idem-empty-drain",
      );
      expect(accepted.hostedSiteCount).toBe(0);
      expect(accepted.status).toBe("queued");
    });
  });

  describe("HostDrainApplier.apply", () => {
    it("evacuates 2 hosted sites sequentially preferring distinct fault domain, marks host drained, audits, and settles succeeded", async () => {
      const siteOneId = await seedSite("one");
      const siteTwoId = await seedSite("two");

      const enqueueOrder: Array<{ siteId: string; targetHostId: string; idempotencyKey: string }> = [];
      const triggerSpy = vi.fn();

      const siteHaMock = {
        enqueueMoveSite: vi.fn(
          async (
            siteId: string,
            rawInput: { targetHostId: string; backupTargetId?: string },
            _actorId: string | null,
            childIdempotencyKey: string,
          ) => {
            enqueueOrder.push({
              siteId,
              targetHostId: rawInput.targetHostId,
              idempotencyKey: childIdempotencyKey,
            });
            const opId = await simulateChildMoveOp(
              siteId,
              rawInput.targetHostId,
              childIdempotencyKey,
              "succeeded",
            );
            return {
              operationId: opId,
              status: "queued" as const,
              siteId,
              sourceHostId,
              targetHostId: rawInput.targetHostId,
              backupTargetId: s3TargetId,
            };
          },
        ),
      } as unknown as SiteHaService;

      const applier = new HostDrainApplier(
        dbClient,
        siteHaMock,
        nodeRouterMock,
        edgeRouteReconcilerMock,
        edgeDnsReconcilerMock,
      );
      applier.pollMs = 0;

      const { accepted, payload } = await startDrainOp({}, "idem-drain-happy");
      reconcileRouteSpy.mockClear();
      reconcileDnsSpy.mockClear();

      await applier.apply(
        {
          id: accepted.operationId,
          organizationId: PLATFORM_OPS_ORG_ID,
          kind: "host.drain",
          resourceId: sourceHostId,
          targetHostId: sourceHostId,
        },
        payload,
        triggerSpy,
      );

      expect(enqueueOrder).toHaveLength(2);
      expect(enqueueOrder[0]!.siteId).toBe(siteOneId);
      expect(enqueueOrder[0]!.targetHostId).toBe(peerDistinctFdHostId);
      expect(enqueueOrder[0]!.idempotencyKey).toBe(`host-drain:${accepted.operationId}:${siteOneId}`);
      expect(enqueueOrder[1]!.siteId).toBe(siteTwoId);
      expect(enqueueOrder[1]!.targetHostId).toBe(peerDistinctFdHostId);
      expect(enqueueOrder[1]!.idempotencyKey).toBe(`host-drain:${accepted.operationId}:${siteTwoId}`);
      expect(triggerSpy).toHaveBeenCalledTimes(2);

      const [drainedHost] = await dbClient.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, sourceHostId))
        .limit(1);
      expect(drainedHost?.status).toBe("drained");

      const [opRow] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, accepted.operationId))
        .limit(1);
      expect(opRow?.status).toBe("succeeded");

      const steps = await dbClient.db
        .select()
        .from(operationSteps)
        .where(eq(operationSteps.operationId, accepted.operationId));
      expect(steps.every((s) => s.status === "succeeded")).toBe(true);

      const [finishedAudit] = await dbClient.db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetId, sourceHostId),
            eq(auditEvents.action, "host.drain.finished"),
          ),
        )
        .limit(1);
      expect(finishedAudit?.details).toMatchObject({
        hostId: sourceHostId,
        movedSiteIds: [siteOneId, siteTwoId],
        drained: true,
      });
      expect(reconcileRouteSpy).toHaveBeenCalledWith(sourceHostId);
      expect(reconcileDnsSpy).toHaveBeenCalledWith(sourceHostId);
    });

    it("keeps host in draining and settles failed on partial evacuation failure", async () => {
      const siteOneId = await seedSite("partial-one");
      const siteTwoId = await seedSite("partial-two");

      const siteHaMock = {
        enqueueMoveSite: vi.fn(
          async (
            siteId: string,
            rawInput: { targetHostId: string },
            _actorId: string | null,
            childIdempotencyKey: string,
          ) => {
            const outcome = siteId === siteOneId ? "succeeded" : "failed";
            const opId = await simulateChildMoveOp(
              siteId,
              rawInput.targetHostId,
              childIdempotencyKey,
              outcome,
            );
            return {
              operationId: opId,
              status: "queued" as const,
              siteId,
              sourceHostId,
              targetHostId: rawInput.targetHostId,
              backupTargetId: s3TargetId,
            };
          },
        ),
      } as unknown as SiteHaService;

      const applier = new HostDrainApplier(
        dbClient,
        siteHaMock,
        nodeRouterMock,
        edgeRouteReconcilerMock,
        edgeDnsReconcilerMock,
      );
      applier.pollMs = 0;

      const { accepted, payload } = await startDrainOp({}, "idem-drain-partial");
      await applier.apply(
        {
          id: accepted.operationId,
          organizationId: PLATFORM_OPS_ORG_ID,
          kind: "host.drain",
          resourceId: sourceHostId,
          targetHostId: sourceHostId,
        },
        payload,
      );

      const [hostAfter] = await dbClient.db
        .select()
        .from(hosts)
        .where(eq(hosts.id, sourceHostId))
        .limit(1);
      expect(hostAfter?.status).toBe("draining");

      const [opRow] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, accepted.operationId))
        .limit(1);
      expect(opRow?.status).toBe("failed");

      const [failedAudit] = await dbClient.db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetId, sourceHostId),
            eq(auditEvents.action, "host.drain.failed"),
          ),
        )
        .limit(1);
      expect(failedAudit?.details).toMatchObject({
        hostId: sourceHostId,
        movedSiteIds: [siteOneId],
        remainingSiteCount: 1,
      });
      expect((failedAudit?.details as { failedSiteIds: Array<{ siteId: string }> }).failedSiteIds).toEqual([
        { siteId: siteTwoId, reason: "INTERNAL_ERROR" },
      ]);
      expect(JSON.stringify(failedAudit?.details)).not.toContain(S3_CANARY_SECRET);
    });
  });

  describe("HostDrainService.resumeHost", () => {
    it("resumes drained and idle draining hosts to ready, triggers reconcilers, and rejects active drain or invalid statuses", async () => {
      // Reject resuming an already-ready host
      await expectControlPlaneError(
        drainService.resumeHost(sourceHostId, {}, actorId),
        "VALIDATION_ERROR",
        "host_not_drained",
      );

      // Enqueue a drain -> host is draining with an active lock
      const accepted = await drainService.enqueueDrain(
        sourceHostId,
        {},
        actorId,
        "idem-resume-lock",
      );
      await expectControlPlaneError(
        drainService.resumeHost(sourceHostId, {}, actorId),
        "RESOURCE_LOCKED",
      );

      // Fail the active drain op -> host remains draining with no active op -> resume succeeds
      await transitionOperation(dbClient.db, accepted.operationId, "processing");
      await transitionOperation(dbClient.db, accepted.operationId, "failed", {
        errorCode: "INTERNAL_ERROR",
        errorMessage: "Stopped",
      });
      reconcileRouteSpy.mockClear();
      reconcileDnsSpy.mockClear();

      const resumedFromDraining = await drainService.resumeHost(sourceHostId, {}, actorId);
      expect(resumedFromDraining.status).toBe("ready");
      expect(reconcileRouteSpy).toHaveBeenCalledWith(sourceHostId);
      expect(reconcileDnsSpy).toHaveBeenCalledWith(sourceHostId);

      // Drained host -> resume succeeds
      await dbClient.db
        .update(hosts)
        .set({ status: "drained" })
        .where(eq(hosts.id, sourceHostId));
      reconcileRouteSpy.mockClear();
      reconcileDnsSpy.mockClear();

      const resumedFromDrained = await drainService.resumeHost(sourceHostId, {}, actorId);
      expect(resumedFromDrained.status).toBe("ready");
      expect(reconcileRouteSpy).toHaveBeenCalledWith(sourceHostId);
      expect(reconcileDnsSpy).toHaveBeenCalledWith(sourceHostId);

      const resumedAudits = await dbClient.db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetId, sourceHostId),
            eq(auditEvents.action, "host.resumed"),
          ),
        );
      expect(resumedAudits).toHaveLength(2);
      expect(resumedAudits.map((row) => (row.details as { previousStatus: string }).previousStatus).sort()).toEqual([
        "drained",
        "draining",
      ]);

      // Offline host cannot be resumed
      await dbClient.db
        .update(hosts)
        .set({ status: "offline" })
        .where(eq(hosts.id, sourceHostId));
      await expectControlPlaneError(
        drainService.resumeHost(sourceHostId, {}, actorId),
        "VALIDATION_ERROR",
        "host_not_drained",
      );
    });
  });

  describe("HostDrainApplier.recover", () => {
    it("returns pending for active child moves, settled once evacuated, and unconfirmed when failed child leaves sites", async () => {
      const siteId = await seedSite("recover-site");
      const db = dbClient.db;

      const drainOp = await enqueueOperationTransactional(db as unknown as HostingPanelDatabase, {
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "host.drain",
        resourceType: "host",
        resourceId: sourceHostId,
        targetHostId: sourceHostId,
        lockKey: `host:${sourceHostId}`,
        idempotencyKey: "idem-drain-recover",
        requestHash: testHash("idem-drain-recover"),
        steps: HOST_DRAIN_STEP_DEFS,
      });
      await db
        .update(hosts)
        .set({ status: "draining" })
        .where(eq(hosts.id, sourceHostId));
      await transitionOperation(db, drainOp.operation.id, "processing");
      await transitionOperation(db, drainOp.operation.id, "unknown", {
        errorCode: "OPERATION_AMBIGUOUS",
        errorMessage: "Interrupted",
      });

      const childOp = await enqueueOperationTransactional(db as unknown as HostingPanelDatabase, {
        organizationId: orgId,
        kind: "site.move",
        resourceType: "site",
        resourceId: siteId,
        targetHostId: peerDistinctFdHostId,
        lockKey: `site:${siteId}`,
        idempotencyKey: `host-drain:${drainOp.operation.id}:${siteId}`,
        requestHash: testHash(`child:${siteId}`),
      });
      await transitionOperation(db, childOp.operation.id, "processing");

      const applier = new HostDrainApplier(
        dbClient,
        {} as unknown as SiteHaService,
        nodeRouterMock,
        edgeRouteReconcilerMock,
        edgeDnsReconcilerMock,
      );

      const ref = {
        id: drainOp.operation.id,
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "host.drain" as const,
        resourceId: sourceHostId,
        targetHostId: sourceHostId,
      };
      const payload: HostDrainOutboxPayload = {
        hostId: sourceHostId,
        targetHostId: null,
        backupTargetId: null,
        actorId,
      };

      expect(await applier.recover(ref, payload)).toBe("pending");

      // Fail child leaving site behind -> unconfirmed
      await transitionOperation(db, childOp.operation.id, "failed", {
        errorCode: "INTERNAL_ERROR",
        errorMessage: "Child failed",
      });
      expect(await applier.recover(ref, payload)).toBe("unconfirmed");

      // New child succeeds and moves site off source host -> settled (Wait: failed child remains, so test clean drain op too)
      const cleanDrainOp = await enqueueOperationTransactional(
        db as unknown as HostingPanelDatabase,
        {
          organizationId: PLATFORM_OPS_ORG_ID,
          kind: "host.drain",
          resourceType: "host",
          resourceId: sourceHostId,
          targetHostId: sourceHostId,
          idempotencyKey: "idem-drain-recover-clean",
          requestHash: testHash("idem-drain-recover-clean"),
          steps: HOST_DRAIN_STEP_DEFS,
        },
      );
      await transitionOperation(db, cleanDrainOp.operation.id, "processing");
      await transitionOperation(db, cleanDrainOp.operation.id, "unknown", {
        errorCode: "OPERATION_AMBIGUOUS",
        errorMessage: "Interrupted",
      });
      await simulateChildMoveOp(
        siteId,
        peerDistinctFdHostId,
        `host-drain:${cleanDrainOp.operation.id}:${siteId}`,
        "succeeded",
      );

      const cleanRef = {
        id: cleanDrainOp.operation.id,
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "host.drain" as const,
        resourceId: sourceHostId,
        targetHostId: sourceHostId,
      };
      expect(await applier.recover(cleanRef, payload)).toBe("settled");

      const [recoveredHost] = await db
        .select()
        .from(hosts)
        .where(eq(hosts.id, sourceHostId))
        .limit(1);
      expect(recoveredHost?.status).toBe("drained");

      const [recoveredOp] = await db
        .select()
        .from(operations)
        .where(eq(operations.id, cleanDrainOp.operation.id))
        .limit(1);
      expect(recoveredOp?.status).toBe("succeeded");
    });

    it("does not settle host.drain as succeeded when the host is offline", async () => {
      const db = dbClient.db;
      const drainOp = await enqueueOperationTransactional(db as unknown as HostingPanelDatabase, {
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "host.drain",
        resourceType: "host",
        resourceId: sourceHostId,
        targetHostId: sourceHostId,
        lockKey: `host:${sourceHostId}`,
        idempotencyKey: "idem-drain-offline-recover",
        requestHash: testHash("idem-drain-offline-recover"),
        steps: HOST_DRAIN_STEP_DEFS,
      });
      await db.update(hosts).set({ status: "offline" }).where(eq(hosts.id, sourceHostId));
      await transitionOperation(db, drainOp.operation.id, "processing");
      await transitionOperation(db, drainOp.operation.id, "unknown", {
        errorCode: "OPERATION_AMBIGUOUS",
        errorMessage: "Interrupted",
      });

      const applier = new HostDrainApplier(
        dbClient,
        {} as unknown as SiteHaService,
        nodeRouterMock,
        edgeRouteReconcilerMock,
        edgeDnsReconcilerMock,
      );
      const outcome = await applier.recover(
        {
          id: drainOp.operation.id,
          organizationId: PLATFORM_OPS_ORG_ID,
          kind: "host.drain",
          resourceId: sourceHostId,
          targetHostId: sourceHostId,
        },
        { hostId: sourceHostId, targetHostId: null, backupTargetId: null, actorId },
      );
      expect(outcome).toBe("unconfirmed");

      const [opAfter] = await db.select().from(operations).where(eq(operations.id, drainOp.operation.id));
      expect(opAfter?.status).toBe("unknown");
    });
  });

  describe("Pass 1 wave C host drain guards", () => {
    it("aborts #waitForChildMove immediately with OPERATION_AMBIGUOUS when signal aborts", async () => {
      const siteId = await seedSite("abort-site");
      const { accepted, payload } = await startDrainOp({}, "idem-drain-abort");
      const controller = new AbortController();

      const siteHaMock = {
        enqueueMoveSite: vi.fn(async (sId: string, rawInput: { targetHostId: string }, _actor: string | null, childKey: string) => {
          const enqueued = await enqueueOperationTransactional(dbClient.db as unknown as HostingPanelDatabase, {
            organizationId: orgId,
            kind: "site.move",
            resourceType: "site",
            resourceId: sId,
            targetHostId: rawInput.targetHostId,
            lockKey: `site:${sId}`,
            idempotencyKey: childKey,
            requestHash: testHash(childKey),
          });
          await transitionOperation(dbClient.db, enqueued.operation.id, "processing");
          return {
            operationId: enqueued.operation.id,
            status: "queued" as const,
            siteId: sId,
            sourceHostId,
            targetHostId: rawInput.targetHostId,
            backupTargetId: s3TargetId,
          };
        }),
      } as unknown as SiteHaService;

      const applier = new HostDrainApplier(
        dbClient,
        siteHaMock,
        nodeRouterMock,
        edgeRouteReconcilerMock,
        edgeDnsReconcilerMock,
      );
      applier.pollMs = 60_000;

      setTimeout(() => controller.abort(), 20);
      const startedMs = Date.now();
      let caught: unknown;
      try {
        await applier.apply(
          {
            id: accepted.operationId,
            organizationId: PLATFORM_OPS_ORG_ID,
            kind: "host.drain",
            resourceId: sourceHostId,
            targetHostId: sourceHostId,
          },
          payload,
          undefined,
          controller.signal,
        );
      } catch (err) {
        caught = err;
      }
      expect(Date.now() - startedMs).toBeLessThan(2_000);
      expect(caught).toBeInstanceOf(ControlPlaneError);
      expect((caught as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect(siteId).toBeTruthy();
    });

    it("throws OPERATION_AMBIGUOUS when #waitForChildMove times out with an active child move", async () => {
      await seedSite("timeout-site");
      const { accepted, payload } = await startDrainOp({}, "idem-drain-timeout");

      const siteHaMock = {
        enqueueMoveSite: vi.fn(async (sId: string, rawInput: { targetHostId: string }, _actor: string | null, childKey: string) => {
          const enqueued = await enqueueOperationTransactional(dbClient.db as unknown as HostingPanelDatabase, {
            organizationId: orgId,
            kind: "site.move",
            resourceType: "site",
            resourceId: sId,
            targetHostId: rawInput.targetHostId,
            lockKey: `site:${sId}`,
            idempotencyKey: childKey,
            requestHash: testHash(childKey),
          });
          await transitionOperation(dbClient.db, enqueued.operation.id, "processing");
          return {
            operationId: enqueued.operation.id,
            status: "queued" as const,
            siteId: sId,
            sourceHostId,
            targetHostId: rawInput.targetHostId,
            backupTargetId: s3TargetId,
          };
        }),
      } as unknown as SiteHaService;

      const applier = new HostDrainApplier(
        dbClient,
        siteHaMock,
        nodeRouterMock,
        edgeRouteReconcilerMock,
        edgeDnsReconcilerMock,
      );
      applier.childTimeoutMs = 0;
      applier.pollMs = 0;

      let caught: unknown;
      try {
        await applier.apply(
          {
            id: accepted.operationId,
            organizationId: PLATFORM_OPS_ORG_ID,
            kind: "host.drain",
            resourceId: sourceHostId,
            targetHostId: sourceHostId,
          },
          payload,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ControlPlaneError);
      expect((caught as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
    });

    it("rejects multi-org drain onto a single unoccupied dedicated explicit target and cross-cluster target at enqueue time", async () => {
      const db = dbClient.db;
      // Add second org's site on a shared-mode source host (so two orgs reside on sourceHostId)
      await db
        .update(hosts)
        .set({ hostingMode: "shared", securityReviewed: true, sharedApproved: true })
        .where(eq(hosts.id, sourceHostId));
      const { allocation: otherAlloc } = await allocateHostTransactional(db, {
        hostId: sourceHostId,
        organizationId: otherOrgId,
        hostingMode: "shared",
        actorId,
      });
      await seedSite("org-a-site");
      const orgBSite = await createSiteTransactional(db, {
        organizationId: otherOrgId,
        hostAllocationId: otherAlloc.id,
        name: "Org B Site",
        slug: "org-b-site",
        initialDomain: "org-b.drain.test",
        initialDomainStatus: "active",
        status: "ready",
        phpVersion: "8.3",
        siteType: WORDPRESS_SITE_TYPE.key,
        actorId,
      });
      await db.update(sites).set({ nodePoolId: poolId }).where(eq(sites.id, orgBSite.site.id));

      await expectControlPlaneError(
        drainService.enqueueDrain(
          sourceHostId,
          { targetHostId: peerDistinctFdHostId, backupTargetId: s3TargetId },
          actorId,
          "idem-multi-org-dedicated",
        ),
        "VALIDATION_ERROR",
        "no_drain_target_available",
      );

      // Cross-cluster explicit target rejected
      const otherClusterId = `cls_${randomUUID().replace(/-/g, "")}`;
      const otherClusterHostId = `host_${randomUUID().replace(/-/g, "")}`;
      await db.insert(clusters).values({
        id: otherClusterId,
        name: "Drain Other Cluster",
        slug: "drain-other-cluster",
      });
      await db.insert(hosts).values({
        id: otherClusterHostId,
        platformInstallationId: installationId,
        name: "Other Cluster Host",
        hostname: "other-cluster.drain.test",
        ipv4Address: "10.9.0.10",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: otherClusterId,
        faultDomainId: fdBId,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      });
      tunnelState[otherClusterHostId] = true;

      await expectControlPlaneError(
        drainService.enqueueDrain(
          sourceHostId,
          { targetHostId: otherClusterHostId, backupTargetId: s3TargetId },
          actorId,
          "idem-drain-cross-cluster",
        ),
        "HOST_POLICY_DENIED",
        "cross_cluster_move_forbidden",
      );

      // Unsupported generic siteType rejected synchronously without transitioning host to draining
      await db.update(sites).set({ siteType: null }).where(eq(sites.id, orgBSite.site.id));
      await expectControlPlaneError(
        drainService.enqueueDrain(
          sourceHostId,
          { targetHostId: peerDistinctFdHostId, backupTargetId: s3TargetId },
          actorId,
          "idem-drain-generic-site",
        ),
        "NOT_SUPPORTED",
      );
      const [hostAfter] = await db.select().from(hosts).where(eq(hosts.id, sourceHostId));
      expect(hostAfter?.status).toBe("ready");
    });

    it("rejects draining a host with an active-active primary site or running secondary site_replica, but allows fenced replicas", async () => {
      const db = dbClient.db;
      const aaSiteId = await seedSite("aa-drain-guard");
      await db.update(sites).set({ haTier: "active-active" }).where(eq(sites.id, aaSiteId));
      await replaceSiteReplicas(db, {
        siteId: aaSiteId,
        organizationId: orgId,
        replicas: [
          {
            hostId: sourceHostId,
            replicaIndex: 0,
            role: "active",
            status: "running",
            fencingEpoch: 1,
            wireguardIp: null,
            publishedPort: null,
          },
          {
            hostId: peerDistinctFdHostId,
            replicaIndex: 1,
            role: "active",
            status: "running",
            fencingEpoch: 1,
            wireguardIp: null,
            publishedPort: null,
          },
        ],
      });

      // Primary host hosting an active-active site is rejected.
      await expectControlPlaneError(
        drainService.enqueueDrain(sourceHostId, {}, actorId, "idem-drain-aa-primary"),
        "HOST_POLICY_DENIED",
        "active_active_site_on_host",
      );

      // Secondary host with 0 hostedSites but a running site_replica is rejected.
      await expectControlPlaneError(
        drainService.enqueueDrain(peerDistinctFdHostId, {}, actorId, "idem-drain-aa-secondary"),
        "HOST_POLICY_DENIED",
        "active_active_site_on_host",
      );

      // Once the secondary replica is fenced, draining that secondary host is allowed.
      await replaceSiteReplicas(db, {
        siteId: aaSiteId,
        organizationId: orgId,
        replicas: [
          {
            hostId: sourceHostId,
            replicaIndex: 0,
            role: "active",
            status: "running",
            fencingEpoch: 1,
            wireguardIp: null,
            publishedPort: null,
          },
          {
            hostId: peerDistinctFdHostId,
            replicaIndex: 1,
            role: "active",
            status: "fenced",
            fencingEpoch: 2,
            wireguardIp: null,
            publishedPort: null,
          },
        ],
      });
      const accepted = await drainService.enqueueDrain(
        peerDistinctFdHostId,
        {},
        actorId,
        "idem-drain-aa-fenced",
      );
      expect(accepted.status).toBe("queued");
    });
  });
});
