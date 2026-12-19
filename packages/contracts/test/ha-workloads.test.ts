import { describe, expect, it } from "vitest";
import {
  BindManagedServiceRequestSchema,
  BindSiteManagedServiceRequestSchema,
  ConfigureWorkloadHaRequestSchema,
  CreateManagedServiceRequestSchema,
  ExternalManagedServiceInputSchema,
  HA_TIERS,
  HaTierSchema,
  MANAGED_SERVICE_KINDS,
  MANAGED_SERVICE_MODES,
  MANAGED_SERVICE_STATUSES,
  ManagedServiceDtoSchema,
  ManagedServiceExternalConfigSchema,
  ManagedServiceKindSchema,
  ManagedServiceModeSchema,
  ManagedServiceStatusSchema,
  NodeFailoverDecisionDtoSchema,
  OBSERVER_HOST_STATUSES,
  ObserverHostStatusSchema,
  RecordObserverReportRequestSchema,
  RotateManagedServiceCredentialsRequestSchema,
  SiteManagedServiceBindingDtoSchema,
  SiteReplicaDtoSchema,
  TenantBackupKeyMetadataDtoSchema,
  TenantComposeImportRequestSchema,
  WORKLOAD_REPLICA_ROLES,
  WORKLOAD_REPLICA_STATUSES,
  WorkloadManagedServiceBindingDtoSchema,
  WorkloadReplicaDtoSchema,
  WorkloadReplicaRoleSchema,
  WorkloadReplicaStatusSchema,
  findForbiddenPublicDtoKeys,
} from "../src/index.js";

const SAMPLE_TS = "2026-12-17T12:00:00.000Z";

describe("@hosting-panel/contracts — HA Tiers, Managed Services & Quorum Failover", () => {
  it("exports canonical enums and Zod schemas", () => {
    expect(HA_TIERS).toEqual(["single", "warm-failover", "active-active"]);
    expect(MANAGED_SERVICE_KINDS).toEqual(["postgres-ha", "mariadb-ha", "s3-ha", "valkey-ha"]);
    expect(MANAGED_SERVICE_MODES).toEqual(["managed", "external"]);
    expect(MANAGED_SERVICE_STATUSES).toEqual(["provisioning", "ready", "degraded", "stopped"]);
    expect(WORKLOAD_REPLICA_ROLES).toEqual(["primary", "active", "standby"]);
    expect(WORKLOAD_REPLICA_STATUSES).toEqual(["provisioning", "running", "degraded", "fenced", "stopped"]);
    expect(OBSERVER_HOST_STATUSES).toEqual(["healthy", "unreachable"]);

    for (const v of HA_TIERS) expect(HaTierSchema.parse(v)).toBe(v);
    for (const v of MANAGED_SERVICE_KINDS) expect(ManagedServiceKindSchema.parse(v)).toBe(v);
    for (const v of MANAGED_SERVICE_MODES) expect(ManagedServiceModeSchema.parse(v)).toBe(v);
    for (const v of MANAGED_SERVICE_STATUSES) expect(ManagedServiceStatusSchema.parse(v)).toBe(v);
    for (const v of WORKLOAD_REPLICA_ROLES) expect(WorkloadReplicaRoleSchema.parse(v)).toBe(v);
    for (const v of WORKLOAD_REPLICA_STATUSES) expect(WorkloadReplicaStatusSchema.parse(v)).toBe(v);
    for (const v of OBSERVER_HOST_STATUSES) expect(ObserverHostStatusSchema.parse(v)).toBe(v);
  });

  it("validates ManagedServiceDtoSchema strictly without encrypted or plaintext credentials", () => {
    const dto = {
      id: "msv_01",
      organizationId: "org_acme",
      clusterId: "cluster_default",
      nodePoolId: "pool_1",
      kind: "postgres-ha" as const,
      name: "app-postgres",
      haTier: "active-active" as const,
      status: "ready" as const,
      endpointHost: "msv-01.cluster.internal",
      endpointPort: 5432,
      fencingEpoch: 2,
      credentialVersion: 3,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };

    expect(ManagedServiceDtoSchema.parse(dto)).toEqual({ ...dto, mode: "managed" });
    expect(findForbiddenPublicDtoKeys({ ...dto, mode: "managed" })).toEqual([]);

    const externalDto = {
      ...dto,
      mode: "external" as const,
      externalConfig: {
        databaseName: "app_prod",
        tlsRequired: true,
      },
    };
    expect(ManagedServiceDtoSchema.parse(externalDto)).toEqual(externalDto);
    expect(findForbiddenPublicDtoKeys(externalDto)).toEqual([]);
    expect(ManagedServiceExternalConfigSchema.safeParse({ databaseName: "app", password: "nope" }).success).toBe(false);

    expect(
      ManagedServiceDtoSchema.safeParse({ ...dto, nodePoolId: null }).success,
    ).toBe(true);

    // Strictly reject any credential or ciphertext fields
    for (const extra of [
      { password: "secret" },
      { credentialsCiphertextBase64: "abc" },
      { ciphertextBase64: "abc" },
      { resolvedSecrets: { DB_PASS: "123" } },
      { privateKey: "pem" },
    ]) {
      expect(ManagedServiceDtoSchema.safeParse({ ...dto, ...extra }).success).toBe(false);
    }

    expect(ManagedServiceDtoSchema.safeParse({ ...dto, endpointPort: 0 }).success).toBe(false);
    expect(ManagedServiceDtoSchema.safeParse({ ...dto, endpointPort: 65536 }).success).toBe(false);
    expect(ManagedServiceDtoSchema.safeParse({ ...dto, fencingEpoch: 0 }).success).toBe(false);
    expect(ManagedServiceDtoSchema.safeParse({ ...dto, credentialVersion: 0 }).success).toBe(false);
  });

  it("validates CreateManagedServiceRequestSchema with kebab/alphanumeric name and warm-failover default", () => {
    const defaulted = CreateManagedServiceRequestSchema.parse({
      clusterId: "cluster_default",
      kind: "valkey-ha",
      name: "cache-01",
    });
    expect(defaulted).toEqual({
      clusterId: "cluster_default",
      kind: "valkey-ha",
      mode: "managed",
      name: "cache-01",
      haTier: "warm-failover",
    });

    const explicit = CreateManagedServiceRequestSchema.parse({
      clusterId: "cluster_default",
      nodePoolId: "pool_shared",
      kind: "s3-ha",
      name: "s3",
      haTier: "active-active",
    });
    expect(explicit.haTier).toBe("active-active");

    for (const badName of ["a", "a".repeat(64), "-bad", "bad-", "bad_name", "BadName", "bad name", "bad.name"]) {
      expect(
        CreateManagedServiceRequestSchema.safeParse({
          clusterId: "cluster_default",
          kind: "mariadb-ha",
          name: badName,
        }).success,
        badName,
      ).toBe(false);
    }
  });

  it("validates WorkloadManagedServiceBindingDtoSchema and BindManagedServiceRequestSchema", () => {
    const req = BindManagedServiceRequestSchema.parse({
      managedServiceId: "msv_01",
      envPrefix: "WP_DB",
    });
    expect(req).toEqual({ managedServiceId: "msv_01", envPrefix: "WP_DB" });

    for (const badPrefix of ["A", "1DB", "wp_db", "WP-DB", "A".repeat(26)]) {
      expect(
        BindManagedServiceRequestSchema.safeParse({
          managedServiceId: "msv_01",
          envPrefix: badPrefix,
        }).success,
        badPrefix,
      ).toBe(false);
    }

    const bindingDto = {
      id: "wmb_01",
      stackId: "stk_wp_1",
      managedServiceId: "msv_01",
      managedServiceName: "wp-mariadb",
      managedServiceKind: "mariadb-ha" as const,
      organizationId: "org_acme",
      envPrefix: "WP_DB",
      credentialVersion: 1,
      createdAt: SAMPLE_TS,
    };
    expect(WorkloadManagedServiceBindingDtoSchema.parse(bindingDto)).toEqual(bindingDto);
    expect(findForbiddenPublicDtoKeys(bindingDto)).toEqual([]);
    expect(
      WorkloadManagedServiceBindingDtoSchema.safeParse({ ...bindingDto, password: "leak" }).success,
    ).toBe(false);
  });

  it("validates WorkloadReplicaDtoSchema and ConfigureWorkloadHaRequestSchema", () => {
    const replica = {
      id: "wrep_01",
      stackId: "stk_wp_1",
      organizationId: "org_acme",
      hostId: "hst_worker_1",
      hostname: "worker-1.internal",
      faultDomainId: "fd_hetzner",
      replicaIndex: 0,
      role: "primary" as const,
      status: "running" as const,
      fencingEpoch: 1,
      wireguardIp: "10.200.0.10",
      publishedPort: 8080,
      leaseExpiresAt: SAMPLE_TS,
      lastSeenAt: SAMPLE_TS,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(WorkloadReplicaDtoSchema.parse(replica)).toEqual(replica);
    expect(findForbiddenPublicDtoKeys(replica)).toEqual([]);

    const minimalReplica = {
      ...replica,
      hostname: undefined,
      faultDomainId: null,
      wireguardIp: null,
      publishedPort: null,
      leaseExpiresAt: null,
      lastSeenAt: null,
    };
    expect(WorkloadReplicaDtoSchema.parse(minimalReplica)).toBeDefined();

    const haConfigDefaults = ConfigureWorkloadHaRequestSchema.parse({
      haTier: "active-active",
      desiredReplicas: 3,
      nodePoolId: "pool_1",
    });
    expect(haConfigDefaults).toEqual({
      haTier: "active-active",
      desiredReplicas: 3,
      nodePoolId: "pool_1",
      usesLocalPosixStorage: false,
      requireDistinctFaultDomains: false,
    });

    expect(
      ConfigureWorkloadHaRequestSchema.safeParse({
        haTier: "single",
        desiredReplicas: 0,
        nodePoolId: "pool_1",
      }).success,
    ).toBe(false);
    expect(
      ConfigureWorkloadHaRequestSchema.safeParse({
        haTier: "active-active",
        desiredReplicas: 33,
        nodePoolId: "pool_1",
      }).success,
    ).toBe(false);
  });

  it("validates TenantComposeImportRequestSchema and TenantBackupKeyMetadataDtoSchema without key material", () => {
    const composeReq = TenantComposeImportRequestSchema.parse({
      nodePoolId: "pool_dedicated_1",
      name: "custom-blog",
      composeYaml: "services:\n  web:\n    image: nginx:alpine\n",
    });
    expect(composeReq.name).toBe("custom-blog");

    expect(
      TenantComposeImportRequestSchema.safeParse({
        nodePoolId: "",
        name: "ab",
        composeYaml: "services: {}",
      }).success,
    ).toBe(false);
    expect(
      TenantComposeImportRequestSchema.safeParse({
        nodePoolId: "pool_1",
        name: "a",
        composeYaml: "services: {}",
      }).success,
    ).toBe(false);
    expect(
      TenantComposeImportRequestSchema.safeParse({
        nodePoolId: "pool_1",
        name: "valid-name",
        composeYaml: "x".repeat(65537),
      }).success,
    ).toBe(false);

    const keyMeta = {
      organizationId: "org_acme",
      keyVersion: 1,
      createdAt: SAMPLE_TS,
    };
    expect(TenantBackupKeyMetadataDtoSchema.parse(keyMeta)).toEqual(keyMeta);
    expect(findForbiddenPublicDtoKeys(keyMeta)).toEqual([]);

    for (const extra of [
      { keyMaterial: "raw" },
      { ciphertextBase64: "abc" },
      { privateKey: "abc" },
      { backupKey: "abc" },
    ]) {
      expect(TenantBackupKeyMetadataDtoSchema.safeParse({ ...keyMeta, ...extra }).success).toBe(false);
    }
  });

  it("validates RecordObserverReportRequestSchema and NodeFailoverDecisionDtoSchema", () => {
    const reportReq = RecordObserverReportRequestSchema.parse({
      targetHostId: "hst_1",
      observerHostId: "hst_2",
      observerFaultDomainId: "fd_2",
      observedStatus: "unreachable",
    });
    expect(reportReq.observedStatus).toBe("unreachable");

    const decision = {
      targetHostId: "hst_1",
      confirmedOffline: true,
      distinctObserverFaultDomains: 2,
      graceWindowElapsed: true,
      fencedWorkloads: 2,
      rotatedManagedServices: 1,
      promotedReplicas: [
        {
          id: "wrep_02",
          stackId: "stk_wp_1",
          organizationId: "org_acme",
          hostId: "hst_2",
          replicaIndex: 0,
          role: "primary" as const,
          status: "running" as const,
          fencingEpoch: 2,
          wireguardIp: "10.200.0.11",
          publishedPort: 8080,
          leaseExpiresAt: SAMPLE_TS,
          lastSeenAt: SAMPLE_TS,
          createdAt: SAMPLE_TS,
          updatedAt: SAMPLE_TS,
        },
      ],
      reason: "Confirmed offline by 2 independent fault domains after grace window",
    };
    expect(NodeFailoverDecisionDtoSchema.parse(decision)).toEqual(decision);
    expect(findForbiddenPublicDtoKeys(decision)).toEqual([]);

    const extendedDecision = {
      ...decision,
      queuedSiteFailovers: [
        { siteId: "site_1", targetHostId: "hst_2", operationId: "op_fail_1" },
      ],
      degradedSiteIds: ["site_2"],
    };
    expect(NodeFailoverDecisionDtoSchema.parse(extendedDecision)).toEqual(extendedDecision);
  });

  it("validates external managed service inputs, credential rotation, site bindings, and site replicas", () => {
    // Reject external block when mode is managed
    expect(
      CreateManagedServiceRequestSchema.safeParse({
        clusterId: "cluster_default",
        kind: "mariadb-ha",
        name: "ext-db",
        mode: "managed",
        external: {
          endpointHost: "db.example.test",
          endpointPort: 3306,
          databaseName: "wp_prod",
          username: "wp_user",
          password: "secret",
        },
      }).success,
    ).toBe(false);

    // Reject mode external without external block
    expect(
      CreateManagedServiceRequestSchema.safeParse({
        clusterId: "cluster_default",
        kind: "mariadb-ha",
        name: "ext-db",
        mode: "external",
      }).success,
    ).toBe(false);

    // External mariadb-ha / postgres-ha require databaseName, username, password
    for (const kind of ["mariadb-ha", "postgres-ha"] as const) {
      expect(
        CreateManagedServiceRequestSchema.safeParse({
          clusterId: "cluster_default",
          kind,
          name: "ext-db",
          mode: "external",
          external: {
            endpointHost: "db.example.test",
            endpointPort: kind === "mariadb-ha" ? 3306 : 5432,
            databaseName: "app_db",
            username: "app_user",
            password: "pw",
            tlsRequired: true,
          },
        }).success,
      ).toBe(true);

      for (const missing of ["databaseName", "username", "password"] as const) {
        const ext = {
          endpointHost: "db.example.test",
          endpointPort: 3306,
          databaseName: "app_db",
          username: "app_user",
          password: "pw",
        };
        delete ext[missing];
        expect(
          CreateManagedServiceRequestSchema.safeParse({
            clusterId: "cluster_default",
            kind,
            name: "ext-db",
            mode: "external",
            external: ext,
          }).success,
          `${kind} missing ${missing}`,
        ).toBe(false);
      }
    }

    // External s3-ha requires bucket, accessKeyId, secretKey
    expect(
      CreateManagedServiceRequestSchema.safeParse({
        clusterId: "cluster_default",
        kind: "s3-ha",
        name: "ext-s3",
        mode: "external",
        external: {
          endpointHost: "s3.example.test",
          endpointPort: 443,
          bucket: "media",
          region: "eu-central-1",
          endpointUrl: "https://s3.example.test",
          forcePathStyle: true,
          accessKeyId: "AKIA123",
          secretKey: "sec",
        },
      }).success,
    ).toBe(true);
    expect(
      CreateManagedServiceRequestSchema.safeParse({
        clusterId: "cluster_default",
        kind: "s3-ha",
        name: "ext-s3",
        mode: "external",
        external: {
          endpointHost: "s3.example.test",
          endpointPort: 443,
          bucket: "media",
        },
      }).success,
    ).toBe(false);

    // External valkey-ha requires password
    expect(
      CreateManagedServiceRequestSchema.safeParse({
        clusterId: "cluster_default",
        kind: "valkey-ha",
        name: "ext-cache",
        mode: "external",
        external: {
          endpointHost: "cache.example.test",
          endpointPort: 6379,
          password: "pw",
        },
      }).success,
    ).toBe(true);
    expect(
      CreateManagedServiceRequestSchema.safeParse({
        clusterId: "cluster_default",
        kind: "valkey-ha",
        name: "ext-cache",
        mode: "external",
        external: {
          endpointHost: "cache.example.test",
          endpointPort: 6379,
        },
      }).success,
    ).toBe(false);

    // Reject whitespace, control characters, and >253-char hostnames in endpointHost
    for (const badHost of ["db host.test", "db\nhost.test", "db\u0000host.test", "a".repeat(254)]) {
      expect(
        ExternalManagedServiceInputSchema.safeParse({
          endpointHost: badHost,
          endpointPort: 3306,
        }).success,
      ).toBe(false);
    }
    expect(
      ExternalManagedServiceInputSchema.safeParse({
        endpointHost: "a".repeat(253),
        endpointPort: 3306,
      }).success,
    ).toBe(true);

    // Reject non-http(s) endpointUrl schemes in both input and external config DTO schemas
    for (const badUrl of ["file:///etc/passwd", "ftp://s3.example.test/bucket"]) {
      expect(
        ExternalManagedServiceInputSchema.safeParse({
          endpointHost: "s3.example.test",
          endpointPort: 443,
          endpointUrl: badUrl,
        }).success,
      ).toBe(false);
      expect(
        ManagedServiceExternalConfigSchema.safeParse({
          endpointUrl: badUrl,
        }).success,
      ).toBe(false);
    }
    for (const goodUrl of ["http://s3.example.test:9000", "https://s3.example.test"]) {
      expect(
        ExternalManagedServiceInputSchema.safeParse({
          endpointHost: "s3.example.test",
          endpointPort: 443,
          endpointUrl: goodUrl,
        }).success,
      ).toBe(true);
      expect(
        ManagedServiceExternalConfigSchema.safeParse({
          endpointUrl: goodUrl,
        }).success,
      ).toBe(true);
    }

    // RotateManagedServiceCredentialsRequestSchema
    expect(
      RotateManagedServiceCredentialsRequestSchema.parse({ username: "u2", password: "p2" }),
    ).toEqual({ username: "u2", password: "p2" });
    expect(
      RotateManagedServiceCredentialsRequestSchema.safeParse({ extra: "nope" }).success,
    ).toBe(false);

    // SiteManagedServiceBindingDtoSchema and BindSiteManagedServiceRequestSchema
    expect(BindSiteManagedServiceRequestSchema.parse({ managedServiceId: "msv_1" })).toEqual({
      managedServiceId: "msv_1",
    });
    expect(
      BindSiteManagedServiceRequestSchema.parse({
        managedServiceId: "msv_1",
        envPrefix: "WP_EXTERNAL_DB",
      }),
    ).toEqual({ managedServiceId: "msv_1", envPrefix: "WP_EXTERNAL_DB" });
    expect(
      BindSiteManagedServiceRequestSchema.safeParse({
        managedServiceId: "msv_1",
        envPrefix: "wp_bad",
      }).success,
    ).toBe(false);

    const siteBinding = {
      id: "smb_1",
      siteId: "site_1",
      managedServiceId: "msv_1",
      managedServiceName: "ext-mariadb",
      managedServiceKind: "mariadb-ha" as const,
      managedServiceMode: "external" as const,
      organizationId: "org_1",
      envPrefix: "WP_EXTERNAL_DB",
      credentialVersion: 2,
      createdAt: SAMPLE_TS,
    };
    expect(SiteManagedServiceBindingDtoSchema.parse(siteBinding)).toEqual(siteBinding);
    expect(findForbiddenPublicDtoKeys(siteBinding)).toEqual([]);
    expect(
      SiteManagedServiceBindingDtoSchema.safeParse({ ...siteBinding, password: "leak" }).success,
    ).toBe(false);

    // SiteReplicaDtoSchema
    const siteReplica = {
      id: "srep_1",
      siteId: "site_1",
      organizationId: "org_1",
      hostId: "hst_1",
      hostname: "worker-1.internal",
      faultDomainId: "fd_a",
      faultDomainName: "AZ-A",
      replicaIndex: 0,
      role: "active" as const,
      status: "running" as const,
      fencingEpoch: 2,
      wireguardIp: "10.200.0.10",
      publishedPort: 18001,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(SiteReplicaDtoSchema.parse(siteReplica)).toEqual(siteReplica);
    expect(findForbiddenPublicDtoKeys(siteReplica)).toEqual([]);
    expect(SiteReplicaDtoSchema.safeParse({ ...siteReplica, extra: true }).success).toBe(false);
  });
});
