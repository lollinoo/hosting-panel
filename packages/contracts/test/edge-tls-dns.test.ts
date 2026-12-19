import { describe, expect, it } from "vitest";
import {
  ACME_CHALLENGE_KINDS,
  AcmeChallengeKindSchema,
  AcmeIssueResultDtoSchema,
  DNS_FAILOVER_HEALTH_STATUSES,
  DNS_FAILOVER_MODES,
  DnsFailoverHealthStatusSchema,
  DnsFailoverModeSchema,
  DnsFailoverRecordDtoSchema,
  EDGE_DNS_ADAPTER_MODES,
  EDGE_DNS_AUTO_SYNC_OUTCOMES,
  EDGE_DNS_VERIFY_STATUSES,
  EDGE_SLA_LEVELS,
  EdgeDnsAdapterModeSchema,
  EdgeDnsAutoSyncEventDtoSchema,
  EdgeDnsAutoSyncOutcomeSchema,
  EdgeDnsFailoverStatusDtoSchema,
  EdgeDnsVerifyDiffDtoSchema,
  EdgeDnsVerifyResultDtoSchema,
  EdgeDnsVerifyStatusSchema,
  EdgeSlaLevelSchema,
  EdgeTlsFleetStatusDtoSchema,
  EdgeTlsNodeStatusDtoSchema,
  EdgeUpstreamBackendSchema,
  LIVE_DNS_FAILOVER_PROVIDERS,
  LiveDnsFailoverProviderSchema,
  RequestAcmeCertificateInputSchema,
  TLS_CERTIFICATE_SOURCES,
  TlsCertificateSourceSchema,
  UpsertDnsFailoverRecordRequestSchema,
  findForbiddenPublicDtoKeys,
} from "../src/index.js";

const SAMPLE_TS = "2026-12-17T12:00:00.000Z";

describe("@hosting-panel/contracts — Edge TLS Fleet, Centralized ACME & Multi-A DNS Failover", () => {
  it("exports canonical enums and Zod schemas", () => {
    expect(DNS_FAILOVER_MODES).toEqual(["managed-multi-a", "static-single-a"]);
    expect(DNS_FAILOVER_HEALTH_STATUSES).toEqual(["healthy", "degraded", "down", "unknown"]);
    expect(EDGE_SLA_LEVELS).toEqual(["full-cross-provider-ha", "worker-failover-only"]);
    expect(TLS_CERTIFICATE_SOURCES).toEqual(["manual", "acme"]);
    expect(ACME_CHALLENGE_KINDS).toEqual(["http-01", "dns-01"]);

    for (const v of DNS_FAILOVER_MODES) expect(DnsFailoverModeSchema.parse(v)).toBe(v);
    for (const v of DNS_FAILOVER_HEALTH_STATUSES) expect(DnsFailoverHealthStatusSchema.parse(v)).toBe(v);
    for (const v of EDGE_SLA_LEVELS) expect(EdgeSlaLevelSchema.parse(v)).toBe(v);
    for (const v of TLS_CERTIFICATE_SOURCES) expect(TlsCertificateSourceSchema.parse(v)).toBe(v);
    for (const v of ACME_CHALLENGE_KINDS) expect(AcmeChallengeKindSchema.parse(v)).toBe(v);
  });

  it("validates EdgeTlsNodeStatusDtoSchema and EdgeTlsFleetStatusDtoSchema without forbidden keys", () => {
    const edge1 = {
      hostId: "hst_edge_1",
      hostname: "edge1.example.com",
      faultDomainId: "fd_hetzner",
      desiredGeneration: 5,
      confirmedGeneration: 5,
      converged: true,
      lastError: null,
      updatedAt: SAMPLE_TS,
    };
    const edge2 = {
      hostId: "hst_edge_2",
      hostname: "edge2.example.com",
      faultDomainId: null,
      desiredGeneration: 5,
      confirmedGeneration: 4,
      converged: false,
      lastError: "edge tunnel offline",
      updatedAt: SAMPLE_TS,
    };

    expect(EdgeTlsNodeStatusDtoSchema.parse(edge1)).toEqual(edge1);
    expect(EdgeTlsNodeStatusDtoSchema.parse(edge2)).toEqual(edge2);

    const fleet = {
      desiredGeneration: 5,
      totalEdges: 2,
      convergedEdges: 1,
      allConverged: false,
      edges: [edge1, edge2],
    };
    expect(EdgeTlsFleetStatusDtoSchema.parse(fleet)).toEqual(fleet);
    expect(findForbiddenPublicDtoKeys(fleet)).toEqual([]);

    expect(
      EdgeTlsNodeStatusDtoSchema.safeParse({ ...edge1, desiredGeneration: -1 }).success,
    ).toBe(false);
    expect(
      EdgeTlsNodeStatusDtoSchema.safeParse({ ...edge1, confirmedGeneration: 1.5 }).success,
    ).toBe(false);
    expect(
      EdgeTlsNodeStatusDtoSchema.safeParse({ ...edge1, updatedAt: "not-a-date" }).success,
    ).toBe(false);
    expect(
      EdgeTlsFleetStatusDtoSchema.safeParse({ ...fleet, totalEdges: -1 }).success,
    ).toBe(false);
  });

  it("validates RequestAcmeCertificateInputSchema and AcmeIssueResultDtoSchema", () => {
    const minimal = RequestAcmeCertificateInputSchema.parse({
      organizationId: "org_1",
      domains: ["app.example.com"],
    });
    expect(minimal).toEqual({
      organizationId: "org_1",
      domains: ["app.example.com"],
      challengeKind: "http-01",
    });

    const full = RequestAcmeCertificateInputSchema.parse({
      organizationId: "org_1",
      domains: ["*.example.com", "example.com"],
      challengeKind: "dns-01",
      siteId: "sit_1",
      name: "Wildcard ACME",
    });
    expect(full.challengeKind).toBe("dns-01");

    expect(
      RequestAcmeCertificateInputSchema.safeParse({
        organizationId: "org_1",
        domains: [],
      }).success,
    ).toBe(false);

    expect(
      RequestAcmeCertificateInputSchema.safeParse({
        organizationId: "org_1",
        domains: Array.from({ length: 11 }, (_, i) => `d${String(i)}.example.com`),
      }).success,
    ).toBe(false);

    expect(
      RequestAcmeCertificateInputSchema.safeParse({
        organizationId: "org_1",
        domains: [""],
      }).success,
    ).toBe(false);

    expect(
      RequestAcmeCertificateInputSchema.safeParse({
        organizationId: "org_1",
        domains: ["app.example.com"],
        challengeKind: "tls-alpn-01",
      }).success,
    ).toBe(false);

    const result = {
      certificateId: "cti_01",
      versionId: "ctv_01",
      domains: ["app.example.com"],
      source: "acme" as const,
      notAfter: SAMPLE_TS,
      edgeSyncTriggered: true,
    };
    expect(AcmeIssueResultDtoSchema.parse(result)).toEqual(result);
    expect(findForbiddenPublicDtoKeys(result)).toEqual([]);
    expect(
      AcmeIssueResultDtoSchema.safeParse({ ...result, source: "manual" }).success,
    ).toBe(false);
  });

  it("validates DnsFailoverRecordDtoSchema and UpsertDnsFailoverRecordRequestSchema with strict RFC hostname", () => {
    const reqDefault = UpsertDnsFailoverRecordRequestSchema.parse({
      clusterId: "cluster_default",
      organizationId: "org_1",
      hostname: "app.example.com",
      mode: "managed-multi-a",
    });
    expect(reqDefault.ttlSeconds).toBe(30);

    const reqExplicit = UpsertDnsFailoverRecordRequestSchema.parse({
      clusterId: "cluster_default",
      organizationId: "org_1",
      hostname: "Sub-1.Example.CO.UK",
      mode: "static-single-a",
      ttlSeconds: 120,
      targetEdgeHostIds: ["hst_1", "hst_2"],
    });
    expect(reqExplicit.ttlSeconds).toBe(120);

    for (const badHost of [
      "",
      "   ",
      "localhost",
      "192.0.2.1",
      "*.example.com",
      "-bad.example.com",
      "bad-.example.com",
      "bad_host.example.com",
      "bad..example.com",
      ".example.com",
      "example.com.",
      "https://example.com",
      "example.com/path",
      "example.com:443",
      `${"a".repeat(64)}.example.com`,
      `${"a".repeat(250)}.com`,
    ]) {
      expect(
        UpsertDnsFailoverRecordRequestSchema.safeParse({
          clusterId: "cluster_default",
          organizationId: "org_1",
          hostname: badHost,
          mode: "managed-multi-a",
        }).success,
        badHost,
      ).toBe(false);
    }

    for (const badTtl of [9, 3601, 30.5]) {
      expect(
        UpsertDnsFailoverRecordRequestSchema.safeParse({
          clusterId: "cluster_default",
          organizationId: "org_1",
          hostname: "app.example.com",
          mode: "managed-multi-a",
          ttlSeconds: badTtl,
        }).success,
      ).toBe(false);
    }

    expect(
      UpsertDnsFailoverRecordRequestSchema.safeParse({
        clusterId: "cluster_default",
        organizationId: "org_1",
        hostname: "app.example.com",
        mode: "managed-multi-a",
        targetEdgeHostIds: Array.from({ length: 17 }, (_, i) => `hst_${String(i)}`),
      }).success,
    ).toBe(false);

    const dto = {
      id: "dfr_01",
      clusterId: "cluster_default",
      organizationId: "org_1",
      hostname: "app.example.com",
      mode: "managed-multi-a" as const,
      ttlSeconds: 30,
      targetEdgeHostIds: ["hst_1", "hst_2"],
      activeIps: ["198.51.100.10", "203.0.113.10"],
      healthStatus: "healthy" as const,
      healthyEdgeCount: 2,
      distinctFaultDomains: 2,
      slaLevel: "full-cross-provider-ha" as const,
      slaNotice: "Active across 2 distinct fault domains",
      lastSyncedAt: SAMPLE_TS,
      lastError: null,
      createdAt: SAMPLE_TS,
      updatedAt: SAMPLE_TS,
    };
    expect(DnsFailoverRecordDtoSchema.parse(dto)).toEqual(dto);
    expect(findForbiddenPublicDtoKeys(dto)).toEqual([]);
  });

  it("validates EdgeUpstreamBackendSchema with strict IPv4 and port/weight bounds", () => {
    const valid = {
      hostId: "hst_worker_1",
      wireguardIp: "10.200.0.12",
      port: 8080,
      weight: 50,
    };
    expect(EdgeUpstreamBackendSchema.parse(valid)).toEqual(valid);
    expect(findForbiddenPublicDtoKeys(valid)).toEqual([]);

    const noWeight = {
      hostId: "hst_worker_1",
      wireguardIp: "10.200.0.12",
      port: 80,
    };
    expect(EdgeUpstreamBackendSchema.parse(noWeight)).toEqual(noWeight);

    for (const badIp of ["not-an-ip", "256.0.0.1", "010.200.0.1", "10.200.0.1/24", "::1", ""]) {
      expect(
        EdgeUpstreamBackendSchema.safeParse({ ...valid, wireguardIp: badIp }).success,
        badIp,
      ).toBe(false);
    }

    for (const badPort of [0, 65536, -1, 80.5]) {
      expect(
        EdgeUpstreamBackendSchema.safeParse({ ...valid, port: badPort }).success,
      ).toBe(false);
    }

    for (const badWeight of [0, 101, -5, 1.5]) {
      expect(
        EdgeUpstreamBackendSchema.safeParse({ ...valid, weight: badWeight }).success,
      ).toBe(false);
    }
  });

  it("exports live DNS failover enums and Zod schemas", () => {
    expect(LIVE_DNS_FAILOVER_PROVIDERS).toEqual(["cloudflare", "hetzner", "ovh"]);
    expect(EDGE_DNS_ADAPTER_MODES).toEqual(["live", "custom", "unconfigured", "unsupported-provider"]);
    expect(EDGE_DNS_AUTO_SYNC_OUTCOMES).toEqual(["synced", "skipped-all-down", "error"]);
    expect(EDGE_DNS_VERIFY_STATUSES).toEqual([
      "connected",
      "custom",
      "unconfigured",
      "unsupported-provider",
      "error",
    ]);

    for (const v of LIVE_DNS_FAILOVER_PROVIDERS) expect(LiveDnsFailoverProviderSchema.parse(v)).toBe(v);
    for (const v of EDGE_DNS_ADAPTER_MODES) expect(EdgeDnsAdapterModeSchema.parse(v)).toBe(v);
    for (const v of EDGE_DNS_AUTO_SYNC_OUTCOMES) expect(EdgeDnsAutoSyncOutcomeSchema.parse(v)).toBe(v);
    for (const v of EDGE_DNS_VERIFY_STATUSES) expect(EdgeDnsVerifyStatusSchema.parse(v)).toBe(v);

    expect(LiveDnsFailoverProviderSchema.safeParse("digitalocean").success).toBe(false);
    expect(EdgeDnsAdapterModeSchema.safeParse("manual").success).toBe(false);
    expect(EdgeDnsAutoSyncOutcomeSchema.safeParse("pending").success).toBe(false);
    expect(EdgeDnsVerifyStatusSchema.safeParse("ok").success).toBe(false);
  });

  it("validates EdgeDnsAutoSyncEventDtoSchema and EdgeDnsFailoverStatusDtoSchema", () => {
    const event = {
      timestamp: SAMPLE_TS,
      recordId: "dfr_01",
      hostname: "app.example.com",
      outcome: "synced" as const,
      previousIps: ["198.51.100.10"],
      activeIps: ["198.51.100.10", "203.0.113.10"],
      error: null,
    };
    expect(EdgeDnsAutoSyncEventDtoSchema.parse(event)).toEqual(event);

    const status = {
      adapterMode: "live" as const,
      provider: "cloudflare" as const,
      supportedProviders: ["cloudflare", "hetzner", "ovh"] as const,
      liveSyncReady: true,
      autoSyncEnabled: true,
      intervalMs: 30000,
      lastReconcileAt: SAMPLE_TS,
      lastAutoSyncAt: SAMPLE_TS,
      lastAutoSyncError: null,
      recentEvents: [event],
    };
    expect(EdgeDnsFailoverStatusDtoSchema.parse(status)).toEqual(status);
    expect(findForbiddenPublicDtoKeys(status)).toEqual([]);

    const unconfigured = {
      ...status,
      adapterMode: "unconfigured" as const,
      provider: null,
      liveSyncReady: false,
      autoSyncEnabled: false,
      intervalMs: null,
      lastReconcileAt: null,
      lastAutoSyncAt: null,
      lastAutoSyncError: "provider credentials missing",
      recentEvents: [],
    };
    expect(EdgeDnsFailoverStatusDtoSchema.parse(unconfigured)).toEqual(unconfigured);

    expect(EdgeDnsFailoverStatusDtoSchema.safeParse({ ...status, provider: "unknown" }).success).toBe(false);
    expect(EdgeDnsFailoverStatusDtoSchema.safeParse({ ...status, intervalMs: 0 }).success).toBe(false);
    expect(EdgeDnsFailoverStatusDtoSchema.safeParse({ ...status, intervalMs: -1 }).success).toBe(false);
    expect(EdgeDnsFailoverStatusDtoSchema.safeParse({ ...status, intervalMs: 1.5 }).success).toBe(false);
    expect(
      EdgeDnsFailoverStatusDtoSchema.safeParse({
        ...status,
        recentEvents: Array.from({ length: 21 }, () => event),
      }).success,
    ).toBe(false);
    expect(EdgeDnsAutoSyncEventDtoSchema.safeParse({ ...event, timestamp: "bad" }).success).toBe(false);
  });

  it("validates EdgeDnsVerifyDiffDtoSchema and EdgeDnsVerifyResultDtoSchema", () => {
    const diff = {
      toCreate: ["203.0.113.10"],
      toUpdate: [],
      toDelete: ["198.51.100.99"],
      unchanged: ["198.51.100.10"],
    };
    expect(EdgeDnsVerifyDiffDtoSchema.parse(diff)).toEqual(diff);

    const result = {
      recordId: "dfr_01",
      hostname: "app.example.com",
      adapterMode: "live" as const,
      status: "connected" as const,
      provider: "hetzner" as const,
      verified: true,
      inSync: false,
      zoneName: "example.com",
      ttlSeconds: 30,
      plannedActiveIps: ["198.51.100.10", "203.0.113.10"],
      remoteIps: ["198.51.100.10", "198.51.100.99"],
      diff,
      error: null,
    };
    expect(EdgeDnsVerifyResultDtoSchema.parse(result)).toEqual(result);
    expect(findForbiddenPublicDtoKeys(result)).toEqual([]);

    expect(
      EdgeDnsVerifyResultDtoSchema.safeParse({ ...result, provider: null, zoneName: null, status: "unconfigured" })
        .success,
    ).toBe(true);
    expect(EdgeDnsVerifyResultDtoSchema.safeParse({ ...result, ttlSeconds: 9 }).success).toBe(false);
    expect(EdgeDnsVerifyResultDtoSchema.safeParse({ ...result, ttlSeconds: 3601 }).success).toBe(false);
    expect(EdgeDnsVerifyResultDtoSchema.safeParse({ ...result, provider: "route53" }).success).toBe(false);
  });
});
