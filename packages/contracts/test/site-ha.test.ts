import { describe, expect, it } from "vitest";
import {
  AdminSiteDtoSchema,
  BACKUP_KINDS,
  ConfigureSiteAvailabilityInputSchema,
  DrainHostInputSchema,
  HEAVY_BACKUP_OPERATION_KINDS,
  HOST_STATUSES,
  HostDrainAcceptedDtoSchema,
  HostStatusSchema,
  MoveSiteInputSchema,
  OPERATION_KINDS,
  ResumeHostInputSchema,
  SiteAvailabilityDtoSchema,
  SiteAvailabilityS3TargetDtoSchema,
  SiteAvailabilityTargetHostDtoSchema,
  SiteDetailDtoSchema,
  SiteMoveAcceptedDtoSchema,
  SiteSummaryDtoSchema,
  ManagedSiteDtoSchema,
  WARM_FAILOVER_INTERVAL_MINUTES,
  WarmFailoverIntervalMinutesSchema,
  findForbiddenPublicDtoKeys,
} from "../src/index.js";

const SAMPLE_TIMESTAMP = "2026-12-19T08:00:00.000Z";

describe("@hosting-panel/contracts — site HA, move, drain & warm failover", () => {
  it("adds draining host status, warm_sync backup kind, and host.drain / site.move operation kinds", () => {
    expect(HOST_STATUSES).toEqual([
      "ready",
      "maintenance",
      "provisioning",
      "draining",
      "drained",
      "offline",
    ]);
    expect(HostStatusSchema.parse("draining")).toBe("draining");
    expect(BACKUP_KINDS).toEqual(["nightly", "manual", "pre_update", "warm_sync"]);
    expect(HEAVY_BACKUP_OPERATION_KINDS).toContain("site.move");
    expect(HEAVY_BACKUP_OPERATION_KINDS).toContain("site.failover_restore");
    expect(OPERATION_KINDS.indexOf("host.drain")).toBe(OPERATION_KINDS.indexOf("host.job") + 1);
    expect(OPERATION_KINDS.indexOf("site.move")).toBe(OPERATION_KINDS.indexOf("site.tls.apply") + 1);
    expect(OPERATION_KINDS.indexOf("site.failover_restore")).toBe(
      OPERATION_KINDS.indexOf("site.move") + 1,
    );
    expect(OPERATION_KINDS.indexOf("site.failover_restore")).toBeLessThan(
      OPERATION_KINDS.indexOf("stack.deploy"),
    );
  });

  it("validates WARM_FAILOVER_INTERVAL_MINUTES strictly", () => {
    expect(WARM_FAILOVER_INTERVAL_MINUTES).toEqual([5, 15, 30, 60]);
    for (const minutes of WARM_FAILOVER_INTERVAL_MINUTES) {
      expect(WarmFailoverIntervalMinutesSchema.parse(minutes)).toBe(minutes);
    }
    for (const bad of [0, 1, 10, 45, 120, "15", null]) {
      expect(WarmFailoverIntervalMinutesSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("adds optional HA fields to AdminSiteDtoSchema without breaking legacy payloads or leaking to tenant DTOs", () => {
    const baseSite = {
      id: "site_1",
      organizationId: "org_1",
      hostAllocationId: "alloc_1",
      name: "Shop",
      slug: "shop",
      status: "ready",
      phpVersion: "8.4",
      siteType: "wordpress",
      createdAt: SAMPLE_TIMESTAMP,
      updatedAt: SAMPLE_TIMESTAMP,
    };
    const legacyAdmin = { ...baseSite, primaryDomain: null, owner: null, template: null };
    const haFields = {
      haTier: "warm-failover" as const,
      warmFailoverIntervalMinutes: 15 as const,
      lastWarmSyncAt: SAMPLE_TIMESTAMP,
    };

    const parsedLegacy = AdminSiteDtoSchema.parse(legacyAdmin);
    expect(parsedLegacy).not.toHaveProperty("haTier");
    expect(parsedLegacy).not.toHaveProperty("warmFailoverIntervalMinutes");
    expect(parsedLegacy).not.toHaveProperty("lastWarmSyncAt");

    const parsedWithHa = AdminSiteDtoSchema.parse({ ...legacyAdmin, ...haFields });
    expect(parsedWithHa.haTier).toBe("warm-failover");
    expect(parsedWithHa.warmFailoverIntervalMinutes).toBe(15);
    expect(parsedWithHa.lastWarmSyncAt).toBe(SAMPLE_TIMESTAMP);
    expect(findForbiddenPublicDtoKeys(parsedWithHa)).toEqual([]);

    const parsedWithNulls = AdminSiteDtoSchema.parse({
      ...legacyAdmin,
      haTier: "single",
      warmFailoverIntervalMinutes: null,
      lastWarmSyncAt: null,
    });
    expect(parsedWithNulls.warmFailoverIntervalMinutes).toBeNull();
    expect(parsedWithNulls.lastWarmSyncAt).toBeNull();

    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, haTier: "invalid" }).success).toBe(false);
    expect(
      AdminSiteDtoSchema.safeParse({ ...legacyAdmin, warmFailoverIntervalMinutes: 20 }).success,
    ).toBe(false);
    expect(AdminSiteDtoSchema.safeParse({ ...legacyAdmin, lastWarmSyncAt: "bad-ts" }).success).toBe(
      false,
    );

    const legacyDetail = {
      ...baseSite,
      services: [],
      domains: [],
      driftSummary: {
        totalServices: 0,
        inSyncCount: 0,
        driftedCount: 0,
        unknownCount: 0,
        overallDriftStatus: "in_sync",
      },
    };
    for (const [schema, payload] of [
      [SiteSummaryDtoSchema, baseSite],
      [ManagedSiteDtoSchema, { ...baseSite, primaryDomain: null }],
      [SiteDetailDtoSchema, legacyDetail],
    ] as const) {
      for (const key of ["haTier", "warmFailoverIntervalMinutes", "lastWarmSyncAt"] as const) {
        expect(Object.keys(schema.shape)).not.toContain(key);
      }
      expect(schema.strict().safeParse({ ...payload, ...haFields }).success).toBe(false);
    }
  });

  it("validates SiteAvailabilityDtoSchema and its nested target host and S3 target DTOs", () => {
    const targetHost = {
      hostId: "hst_worker_2",
      name: "Worker 2",
      hostname: "worker-2.internal",
      faultDomainId: "fd_b",
      faultDomainName: "AZ-B",
      nodePoolId: "pool_1",
      hostingMode: "dedicated" as const,
      tunnelConnected: true,
    };
    expect(SiteAvailabilityTargetHostDtoSchema.parse(targetHost)).toEqual(targetHost);

    const s3Target = {
      id: "btgt_01",
      name: "Offsite S3",
      faultDomainId: "fd_c",
      faultDomainName: "Offsite-EU",
      enabled: true,
      distinctFaultDomain: true,
    };
    expect(SiteAvailabilityS3TargetDtoSchema.parse(s3Target)).toEqual(s3Target);

    const availability = {
      siteId: "site_1",
      haTier: "warm-failover" as const,
      fencingEpoch: 2,
      nodePoolId: "pool_1",
      warmFailoverTargetId: "btgt_01",
      warmFailoverTargetName: "Offsite S3",
      warmFailoverIntervalMinutes: 30 as const,
      lastWarmSyncAt: SAMPLE_TIMESTAMP,
      hostId: "hst_worker_1",
      hostName: "Worker 1",
      hostHostname: "worker-1.internal",
      faultDomainId: "fd_a",
      faultDomainName: "AZ-A",
      healthyWorkerCount: 2,
      eligibleTargetHosts: [targetHost],
      eligibleS3Targets: [s3Target],
    };
    expect(SiteAvailabilityDtoSchema.parse(availability)).toEqual(availability);
    expect(findForbiddenPublicDtoKeys(availability)).toEqual([]);

    expect(SiteAvailabilityDtoSchema.safeParse({ ...availability, fencingEpoch: 0 }).success).toBe(
      false,
    );
    expect(
      SiteAvailabilityDtoSchema.safeParse({ ...availability, healthyWorkerCount: -1 }).success,
    ).toBe(false);
    expect(
      SiteAvailabilityDtoSchema.safeParse({ ...availability, warmFailoverIntervalMinutes: 10 })
        .success,
    ).toBe(false);

    const activeActiveAvailability = {
      ...availability,
      haTier: "active-active" as const,
      bindings: [
        {
          id: "smb_1",
          siteId: "site_1",
          managedServiceId: "msv_1",
          managedServiceName: "ext-db",
          managedServiceKind: "mariadb-ha" as const,
          managedServiceMode: "external" as const,
          organizationId: "org_1",
          envPrefix: "WP_EXTERNAL_DB",
          credentialVersion: 1,
          createdAt: SAMPLE_TIMESTAMP,
        },
      ],
      replicas: [
        {
          id: "srep_1",
          siteId: "site_1",
          organizationId: "org_1",
          hostId: "hst_worker_1",
          replicaIndex: 0,
          role: "active" as const,
          status: "running" as const,
          fencingEpoch: 2,
          wireguardIp: "10.200.0.10",
          publishedPort: 18001,
          createdAt: SAMPLE_TIMESTAMP,
          updatedAt: SAMPLE_TIMESTAMP,
        },
      ],
      eligibleExternalServices: [
        {
          id: "msv_1",
          organizationId: "org_1",
          clusterId: "cluster_1",
          nodePoolId: null,
          kind: "mariadb-ha" as const,
          mode: "external" as const,
          externalConfig: { databaseName: "wp_prod", tlsRequired: true },
          name: "ext-db",
          haTier: "active-active" as const,
          status: "ready" as const,
          endpointHost: "db.example.test",
          endpointPort: 3306,
          fencingEpoch: 1,
          credentialVersion: 1,
          createdAt: SAMPLE_TIMESTAMP,
          updatedAt: SAMPLE_TIMESTAMP,
        },
      ],
    };
    expect(SiteAvailabilityDtoSchema.parse(activeActiveAvailability)).toEqual(
      activeActiveAvailability,
    );
    expect(findForbiddenPublicDtoKeys(activeActiveAvailability)).toEqual([]);
  });

  it("validates strict input schemas and accepted response DTOs", () => {
    expect(
      ConfigureSiteAvailabilityInputSchema.parse({
        haTier: "warm-failover",
        warmFailoverTargetId: "btgt_01",
        warmFailoverIntervalMinutes: 15,
        nodePoolId: "pool_1",
      }),
    ).toEqual({
      haTier: "warm-failover",
      warmFailoverTargetId: "btgt_01",
      warmFailoverIntervalMinutes: 15,
      nodePoolId: "pool_1",
    });
    expect(ConfigureSiteAvailabilityInputSchema.parse({ haTier: "single" })).toEqual({
      haTier: "single",
    });
    expect(
      ConfigureSiteAvailabilityInputSchema.parse({ haTier: "active-active" }),
    ).toEqual({ haTier: "active-active" });
    expect(
      ConfigureSiteAvailabilityInputSchema.safeParse({ haTier: "invalid-tier" }).success,
    ).toBe(false);
    expect(
      ConfigureSiteAvailabilityInputSchema.safeParse({ haTier: "single", extra: true }).success,
    ).toBe(false);
    expect(
      ConfigureSiteAvailabilityInputSchema.safeParse({
        haTier: "warm-failover",
        warmFailoverIntervalMinutes: 7,
      }).success,
    ).toBe(false);

    expect(
      MoveSiteInputSchema.parse({ targetHostId: "hst_2", backupTargetId: "btgt_01" }),
    ).toEqual({ targetHostId: "hst_2", backupTargetId: "btgt_01" });
    expect(MoveSiteInputSchema.parse({ targetHostId: "hst_2" })).toEqual({
      targetHostId: "hst_2",
    });
    expect(MoveSiteInputSchema.safeParse({ targetHostId: "" }).success).toBe(false);
    expect(
      MoveSiteInputSchema.safeParse({ targetHostId: "hst_2", extra: "no" }).success,
    ).toBe(false);

    const moveAccepted = {
      operationId: "op_move_1",
      status: "queued" as const,
      siteId: "site_1",
      sourceHostId: "hst_1",
      targetHostId: "hst_2",
      backupTargetId: "btgt_01",
    };
    expect(SiteMoveAcceptedDtoSchema.parse(moveAccepted)).toEqual(moveAccepted);
    expect(findForbiddenPublicDtoKeys(moveAccepted)).toEqual([]);

    expect(DrainHostInputSchema.parse({})).toEqual({});
    expect(
      DrainHostInputSchema.parse({ targetHostId: "hst_2", backupTargetId: "btgt_01" }),
    ).toEqual({ targetHostId: "hst_2", backupTargetId: "btgt_01" });
    expect(DrainHostInputSchema.safeParse({ targetHostId: "" }).success).toBe(false);
    expect(DrainHostInputSchema.safeParse({ force: true }).success).toBe(false);

    const drainAccepted = {
      operationId: "op_drain_1",
      status: "queued" as const,
      hostId: "hst_1",
      hostedSiteCount: 3,
    };
    expect(HostDrainAcceptedDtoSchema.parse(drainAccepted)).toEqual(drainAccepted);
    expect(findForbiddenPublicDtoKeys(drainAccepted)).toEqual([]);
    expect(
      HostDrainAcceptedDtoSchema.safeParse({ ...drainAccepted, hostedSiteCount: -1 }).success,
    ).toBe(false);

    expect(ResumeHostInputSchema.parse({})).toEqual({});
    expect(ResumeHostInputSchema.safeParse({ extra: 1 }).success).toBe(false);
  });
});
