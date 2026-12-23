import {
  EdgeDnsFailoverStatusDtoSchema,
  EdgeDnsVerifyResultDtoSchema,
} from "@hosting-panel/contracts";
import {
  DEMO_IDS,
  acquireOrRenewControlPlaneLease,
  createCluster,
  createDatabaseClient,
  findDnsFailoverRecordById,
  hosts,
  releaseControlPlaneLease,
  seedPhase1Dataset,
  updateDnsFailoverSyncResult,
  upsertDnsFailoverRecord,
  upsertDnsProviderSettings,
  type DatabaseClient,
} from "@hosting-panel/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import {
  EdgeDnsFailoverService,
  type DnsRecordSyncPort,
} from "../src/dns/edge-dns-failover.service.js";
import { EdgeDnsReconcilerService } from "../src/dns/edge-dns-reconciler.service.js";
import { LiveDnsRecordSyncService } from "../src/dns/live-dns-record-sync.service.js";
import {
  createLiveDnsProviderAdapter,
  isLiveDnsFailoverProvider,
  type DnsProviderFetch,
} from "../src/dns/providers/index.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

const MASTER_KEY_BYTES = Buffer.alloc(32, 0x3a);
const MASTER_KEY_HEX = MASTER_KEY_BYTES.toString("hex");
const WRONG_MASTER_KEY_BYTES = Buffer.alloc(32, 0x99);
const CF_SECRET_TOKEN = "cf_live_super_secret_token_abc123";
const EDGE_IP_1 = "198.51.100.1";
const EDGE_IP_2 = "203.0.113.2";

function makeConfig(masterKey: Buffer = MASTER_KEY_BYTES): ControlPlaneRuntimeConfig {
  return {
    oidcIssuer: "https://auth.example.test",
    oidcAudience: "hosting-panel-api",
    enableDevOidc: false,
    runtimeBackend: "local-simulator",
    secretsMasterKey: masterKey,
    jwtSigningKeyPem: null,
    autoProcessOutbox: false,
  };
}

function makeNodeRouter(connectedHostIds: Set<string>): NodeRouterService {
  return {
    isTunnelConnected: (hostId: string) => connectedHostIds.has(hostId),
  } as unknown as NodeRouterService;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function seedTwoRemoteEdgeNodes(dbClient: DatabaseClient, clusterId: string) {
  await dbClient.db.insert(hosts).values([
    {
      id: "hst_edge_1",
      platformInstallationId: DEMO_IDS.installation,
      name: "Edge 1",
      hostname: "edge-1.example.test",
      ipv4Address: EDGE_IP_1,
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 2000,
      totalMemoryBytes: "2147483648",
      totalStorageBytes: "21474836480",
      clusterId,
      nodeRoles: ["edge"],
      transportMode: "remote-outbound",
      networkExposure: "public-direct",
      enrollmentStatus: "enrolled",
    },
    {
      id: "hst_edge_2",
      platformInstallationId: DEMO_IDS.installation,
      name: "Edge 2",
      hostname: "edge-2.example.test",
      ipv4Address: EDGE_IP_2,
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 2000,
      totalMemoryBytes: "2147483648",
      totalStorageBytes: "21474836480",
      clusterId,
      nodeRoles: ["edge"],
      transportMode: "remote-outbound",
      networkExposure: "public-direct",
      enrollmentStatus: "enrolled",
    },
  ]);
}

describe("DNS provider registry helpers", () => {
  it("recognizes only live DNS failover providers and constructs matching adapters", () => {
    expect(isLiveDnsFailoverProvider("cloudflare")).toBe(true);
    expect(isLiveDnsFailoverProvider("hetzner")).toBe(true);
    expect(isLiveDnsFailoverProvider("ovh")).toBe(true);
    expect(isLiveDnsFailoverProvider("ionos")).toBe(false);
    expect(isLiveDnsFailoverProvider("digitalocean")).toBe(false);
    expect(isLiveDnsFailoverProvider(null)).toBe(false);
    expect(isLiveDnsFailoverProvider(undefined)).toBe(false);

    expect(
      createLiveDnsProviderAdapter("cloudflare", { CLOUDFLARE_DNS_API_TOKEN: CF_SECRET_TOKEN })
        .provider,
    ).toBe("cloudflare");
    expect(
      createLiveDnsProviderAdapter("hetzner", { HETZNER_API_TOKEN: "hetzner_token_12345" })
        .provider,
    ).toBe("hetzner");
    expect(
      createLiveDnsProviderAdapter("ovh", {
        OVH_ENDPOINT: "ovh-eu",
        OVH_APPLICATION_KEY: "app_key_1234",
        OVH_APPLICATION_SECRET: "app_sec_5678",
        OVH_CONSUMER_KEY: "cons_key_9012",
      }).provider,
    ).toBe("ovh");
  });
});

describe("LiveDnsRecordSyncService & EdgeDnsFailoverService status/verify", () => {
  let dbClient: DatabaseClient;
  let clusterId: string;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db);
    const cluster = await createCluster(dbClient.db, {
      slug: "edge-dns-test",
      name: "Edge DNS Test Cluster",
    });
    clusterId = cluster.id;
    await seedTwoRemoteEdgeNodes(dbClient, clusterId);
  });

  afterEach(async () => {
    await dbClient.close();
  });

  it("handles unconfigured dns_provider_settings without decrypting", async () => {
    const syncService = new LiveDnsRecordSyncService(dbClient, makeConfig(WRONG_MASTER_KEY_BYTES));
    const status = await syncService.getAdapterStatus();
    expect(status).toEqual({
      adapterMode: "unconfigured",
      provider: null,
      liveSyncReady: false,
    });

    const syncRes = await syncService.syncARecords("app.example.test", [EDGE_IP_1], 30);
    expect(syncRes).toEqual({ skipped: true });

    const verifyRes = await syncService.verifyARecords("app.example.test", [EDGE_IP_1], 30);
    expect(verifyRes).toEqual({
      adapterMode: "unconfigured",
      status: "unconfigured",
      provider: null,
      verified: false,
      inSync: false,
      zoneName: null,
      remoteIps: [],
      diff: { toCreate: [EDGE_IP_1], toUpdate: [], toDelete: [], unchanged: [] },
      error: null,
    });
  });

  it("publishes an unchanged local plan once on enabling and switching live providers", async () => {
    const live = new LiveDnsRecordSyncService(dbClient, makeConfig());
    const failover = new EdgeDnsFailoverService(dbClient, makeNodeRouter(new Set(["hst_edge_1"])), live);
    const reconciler = new EdgeDnsReconcilerService(dbClient, failover, undefined, { minSyncIntervalMs: 0 });
    const record = await failover.upsertRecord({
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "app.example.test",
      mode: "static-single-a",
      ttlSeconds: 30,
    });
    expect(record.activeIps).toEqual([EDGE_IP_1]);
    expect((await failover.renderClusterZone(clusterId)).zoneText).toContain(EDGE_IP_1);
    expect((await reconciler.reconcileAllClusters()).skippedUnchanged).toBe(1);

    const sync = vi.spyOn(live, "syncARecords").mockResolvedValue({
      providerRecordIds: { [EDGE_IP_1]: "rec_1" },
    });
    const rotations: { provider: "cloudflare" | "hetzner"; credentials: Record<string, string> }[] = [
      { provider: "cloudflare", credentials: { CLOUDFLARE_DNS_API_TOKEN: CF_SECRET_TOKEN } },
      { provider: "hetzner", credentials: { HETZNER_API_TOKEN: "hetzner_token_12345" } },
      { provider: "hetzner", credentials: { HETZNER_API_TOKEN: "hetzner_token_rotated" } },
    ];
    for (const settings of rotations) {
      await upsertDnsProviderSettings(dbClient.db, MASTER_KEY_HEX, {
        ...settings,
        actorId: DEMO_IDS.users.infra,
      });
      expect((await reconciler.reconcileAllClusters()).synced).toBe(1);
      expect((await reconciler.reconcileAllClusters()).skippedUnchanged).toBe(1);
      expect(sync).toHaveBeenCalledExactlyOnceWith(record.hostname, [EDGE_IP_1], 30);
      sync.mockClear();
    }
  });

  it("skips unsupported providers and preserves existing providerRecordIds on EdgeDnsFailoverService.syncRecord", async () => {
    await upsertDnsProviderSettings(dbClient.db, MASTER_KEY_HEX, {
      provider: "ionos",
      credentials: { IONOS_API_KEY: "ionos_secret_key_xyz" },
      actorId: DEMO_IDS.users.infra,
    });

    const syncService = new LiveDnsRecordSyncService(dbClient, makeConfig(WRONG_MASTER_KEY_BYTES));
    expect(await syncService.getAdapterStatus()).toEqual({
      adapterMode: "unsupported-provider",
      provider: "ionos",
      liveSyncReady: false,
    });
    // Unsupported providers must return skipped without attempting credential decryption.
    expect(await syncService.syncARecords("app.example.test", [EDGE_IP_1], 30)).toEqual({
      skipped: true,
    });
    expect(await syncService.verifyARecords("app.example.test", [EDGE_IP_1], 30)).toMatchObject({
      adapterMode: "unsupported-provider",
      status: "unsupported-provider",
      provider: "ionos",
      verified: false,
      inSync: false,
      error: null,
    });

    // Live sync reads encrypted settings with the real master key and returns skipped for unsupported providers.
    const liveWithRealKey = new LiveDnsRecordSyncService(dbClient, makeConfig());
    expect(await liveWithRealKey.syncARecords("app.example.test", [EDGE_IP_1], 30)).toEqual({
      skipped: true,
    });

    const failoverService = new EdgeDnsFailoverService(
      dbClient,
      makeNodeRouter(new Set(["hst_edge_1"])),
      liveWithRealKey,
    );
    const created = await upsertDnsFailoverRecord(dbClient.db, {
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "app.example.test",
      mode: "managed-multi-a",
      ttlSeconds: 30,
    });
    await updateDnsFailoverSyncResult(dbClient.db, {
      id: created.id,
      activeIps: [EDGE_IP_2],
      providerRecordIds: { [EDGE_IP_2]: "rec_existing_1" },
      healthStatus: "degraded",
      lastSyncedAt: new Date(),
      lastError: "previous transient failure",
    });

    const updatedDto = await failoverService.syncRecord(created.id);
    expect(updatedDto.activeIps).toEqual([EDGE_IP_1]);
    expect(updatedDto.lastError).toBeNull();
    expect(updatedDto.lastSyncedAt).not.toBeNull();

    const stored = await findDnsFailoverRecordById(dbClient.db, created.id);
    expect(stored?.providerRecordIds).toEqual({ [EDGE_IP_2]: "rec_existing_1" });
  });

  it("syncs and dry-run verifies live Cloudflare records and sanitizes provider errors", async () => {
    await upsertDnsProviderSettings(dbClient.db, MASTER_KEY_HEX, {
      provider: "cloudflare",
      credentials: { CLOUDFLARE_DNS_API_TOKEN: CF_SECRET_TOKEN },
      actorId: DEMO_IDS.users.infra,
    });

    const methods: Array<{ method: string; url: string }> = [];
    let failNext = false;
    const fetchMock: DnsProviderFetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      methods.push({ method, url });

      if (failNext) {
        return new Response(
          `invalid token ${CF_SECRET_TOKEN} (${encodeURIComponent(CF_SECRET_TOKEN)})`,
          { status: 401 },
        );
      }

      if (method === "GET" && url.includes("/zones?")) {
        return jsonResponse({
          success: true,
          result: [{ id: "zone_1", name: "example.test", status: "active" }],
        });
      }
      if (method === "GET" && url.includes("/zones/zone_1/dns_records")) {
        return jsonResponse({
          success: true,
          result: [
            {
              id: "cf_rec_1",
              type: "A",
              name: "app.example.test",
              content: EDGE_IP_1,
              ttl: 30,
              proxied: false,
            },
          ],
          result_info: { page: 1, total_pages: 1 },
        });
      }
      if (method === "POST" && url.endsWith("/zones/zone_1/dns_records")) {
        return jsonResponse({
          success: true,
          result: { id: "cf_rec_2" },
        });
      }
      throw new Error(`Unexpected Cloudflare request: ${method} ${url}`);
    };

    const syncService = new LiveDnsRecordSyncService(dbClient, makeConfig(), {
      fetchImpl: fetchMock,
    });

    // Status read must not decrypt secrets even if the master key differs.
    const statusReader = new LiveDnsRecordSyncService(
      dbClient,
      makeConfig(WRONG_MASTER_KEY_BYTES),
      { fetchImpl: fetchMock },
    );
    expect(await statusReader.getAdapterStatus()).toEqual({
      adapterMode: "live",
      provider: "cloudflare",
      liveSyncReady: true,
      providerUpdatedAt: expect.any(Date),
    });
    // Decryption failure on verify must return a structured error result instead of throwing HTTP 500.
    const decryptErrVerify = await statusReader.verifyARecords("app.example.test", [EDGE_IP_1], 30);
    expect(decryptErrVerify).toMatchObject({
      adapterMode: "live",
      status: "error",
      provider: "cloudflare",
      verified: false,
      inSync: false,
      zoneName: null,
      remoteIps: [],
      diff: { toCreate: [], toUpdate: [], toDelete: [], unchanged: [] },
    });
    expect(decryptErrVerify.error).toBeTruthy();

    const connected = new Set(["hst_edge_1", "hst_edge_2"]);
    const failoverService = new EdgeDnsFailoverService(
      dbClient,
      makeNodeRouter(connected),
      syncService,
    );
    const created = await upsertDnsFailoverRecord(dbClient.db, {
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "app.example.test",
      mode: "managed-multi-a",
      ttlSeconds: 30,
    });

    // Verify runs dry-run GET calls only and reports pending creation of EDGE_IP_2.
    const verified = await failoverService.verifyRecord(created.id);
    expect(EdgeDnsVerifyResultDtoSchema.parse(verified)).toEqual({
      recordId: created.id,
      hostname: "app.example.test",
      adapterMode: "live",
      status: "connected",
      provider: "cloudflare",
      verified: true,
      inSync: false,
      zoneName: "example.test",
      ttlSeconds: 30,
      plannedActiveIps: [EDGE_IP_1, EDGE_IP_2],
      remoteIps: [EDGE_IP_1],
      diff: {
        toCreate: [EDGE_IP_2],
        toUpdate: [],
        toDelete: [],
        unchanged: [EDGE_IP_1],
      },
      error: null,
    });
    expect(methods.every((entry) => entry.method === "GET")).toBe(true);

    // Sync writes only the missing EDGE_IP_2 record and stores providerRecordIds.
    methods.length = 0;
    const synced = await failoverService.syncRecord(created.id);
    expect(synced.activeIps).toEqual([EDGE_IP_1, EDGE_IP_2]);
    expect(methods.some((entry) => entry.method === "POST")).toBe(true);
    const stored = await findDnsFailoverRecordById(dbClient.db, created.id);
    expect(stored?.providerRecordIds).toEqual({
      [EDGE_IP_1]: "cf_rec_1",
      [EDGE_IP_2]: "cf_rec_2",
    });

    // Provider error sanitization must redact raw token in both sync and verify paths.
    failNext = true;
    await expect(syncService.syncARecords("app.example.test", [EDGE_IP_1], 30)).rejects.toThrow(
      /\[REDACTED\]/,
    );
    await expect(
      syncService.syncARecords("app.example.test", [EDGE_IP_1], 30),
    ).rejects.not.toThrow(CF_SECRET_TOKEN);

    const verifyErr = await failoverService.verifyRecord(created.id);
    expect(verifyErr.status).toBe("error");
    expect(verifyErr.verified).toBe(false);
    expect(verifyErr.inSync).toBe(false);
    expect(verifyErr.error).toContain("[REDACTED]");
    expect(verifyErr.error).not.toContain(CF_SECRET_TOKEN);
  });

  it("retries pending OVH /refresh on empty diff and keeps OVH_ENDPOINT unredacted in errors", async () => {
    const ovhAppKey = "ovh_app_key_secret_111";
    const ovhAppSecret = "ovh_app_secret_222";
    const ovhConsumerKey = "ovh_consumer_key_333";
    await upsertDnsProviderSettings(dbClient.db, MASTER_KEY_HEX, {
      provider: "ovh",
      credentials: {
        OVH_ENDPOINT: "ovh-eu",
        OVH_APPLICATION_KEY: ovhAppKey,
        OVH_APPLICATION_SECRET: ovhAppSecret,
        OVH_CONSUMER_KEY: ovhConsumerKey,
      },
      actorId: DEMO_IDS.users.infra,
    });

    const draftRecords = new Map<number, { id: number; target: string; ttl: number }>();
    let nextId = 101;
    let refreshAttempts = 0;
    const recordedCalls: Array<{ method: string; path: string }> = [];

    const fetchMock: DnsProviderFetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const apiPath = url.pathname.replace(/^\/1\.0/, "");
      recordedCalls.push({ method, path: apiPath });

      if (method === "GET" && apiPath === "/auth/time") {
        return jsonResponse(1_700_000_000);
      }
      if (method === "GET" && apiPath === "/domain/zone") {
        return jsonResponse(["example.test"]);
      }
      if (method === "GET" && apiPath === "/domain/zone/example.test/record") {
        return jsonResponse([...draftRecords.keys()]);
      }
      const recordMatch = /^\/domain\/zone\/example\.test\/record\/(\d+)$/.exec(apiPath);
      if (method === "GET" && recordMatch) {
        const rec = draftRecords.get(Number(recordMatch[1]));
        if (!rec) return jsonResponse({ message: "not found" }, 404);
        return jsonResponse({
          id: rec.id,
          fieldType: "A",
          subDomain: "app",
          target: rec.target,
          ttl: rec.ttl,
        });
      }
      if (method === "POST" && apiPath === "/domain/zone/example.test/record") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { target: string; ttl: number };
        const id = nextId;
        nextId += 1;
        draftRecords.set(id, { id, target: body.target, ttl: body.ttl });
        return jsonResponse({ id });
      }
      if (method === "POST" && apiPath === "/domain/zone/example.test/refresh") {
        refreshAttempts += 1;
        if (refreshAttempts === 1) {
          return new Response(
            `refresh failed on ovh-eu for app=${ovhAppKey} secret=${ovhAppSecret} consumer=${ovhConsumerKey}`,
            { status: 503 },
          );
        }
        return jsonResponse({});
      }
      throw new Error(`Unexpected OVH request: ${method} ${url.toString()}`);
    };

    const syncService = new LiveDnsRecordSyncService(dbClient, makeConfig(), {
      fetchImpl: fetchMock,
      nowMs: () => 1_700_000_000_000,
    });

    let firstErrorMessage = "";
    try {
      await syncService.syncARecords("app.example.test", [EDGE_IP_1], 60);
    } catch (err) {
      firstErrorMessage = err instanceof Error ? err.message : String(err);
    }
    expect(firstErrorMessage).toContain("ovh-eu");
    expect(firstErrorMessage).toContain("[REDACTED]");
    expect(firstErrorMessage).not.toContain(ovhAppKey);
    expect(firstErrorMessage).not.toContain(ovhAppSecret);
    expect(firstErrorMessage).not.toContain(ovhConsumerKey);
    expect(refreshAttempts).toBe(1);

    // Second sync sees the draft record already matches (empty diff) but must still retry /refresh.
    recordedCalls.length = 0;
    const retryResult = await syncService.syncARecords("app.example.test", [EDGE_IP_1], 60);
    expect(retryResult).toEqual({ providerRecordIds: { [EDGE_IP_1]: "101" } });
    expect(refreshAttempts).toBe(2);
    expect(
      recordedCalls.some(
        (call) => call.method === "POST" && call.path === "/domain/zone/example.test/record",
      ),
    ).toBe(false);
    expect(
      recordedCalls.some(
        (call) => call.method === "POST" && call.path === "/domain/zone/example.test/refresh",
      ),
    ).toBe(true);
  });

  it("checks the docker-executor tunnel component specifically when evaluating Edge connectivity", async () => {
    const router = {
      isTunnelConnected: (hostId: string, component?: string) => {
        if (hostId === "hst_edge_1") {
          return component === "docker-executor";
        }
        // Edge 2 has host-agent connected, but docker-executor (Traefik ingress) is disconnected.
        return component === "host-agent";
      },
    } as unknown as NodeRouterService;

    const failoverService = new EdgeDnsFailoverService(dbClient, router);
    const created = await failoverService.upsertRecord({
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "component-check.example.test",
      mode: "managed-multi-a",
      ttlSeconds: 30,
    });
    expect(created.activeIps).toEqual([EDGE_IP_1]);
  });

  it("supports unconfigured and custom sync ports on getAdapterStatus and verifyRecord", async () => {
    const created = await upsertDnsFailoverRecord(dbClient.db, {
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "custom.example.test",
      mode: "managed-multi-a",
      ttlSeconds: 30,
    });
    await updateDnsFailoverSyncResult(dbClient.db, {
      id: created.id,
      activeIps: [EDGE_IP_1],
      providerRecordIds: {},
      healthStatus: "degraded",
      lastSyncedAt: new Date(),
      lastError: null,
    });

    const connected = new Set(["hst_edge_1", "hst_edge_2"]);
    const noPort = new EdgeDnsFailoverService(dbClient, makeNodeRouter(connected));
    expect(await noPort.getAdapterStatus()).toEqual({
      adapterMode: "unconfigured",
      provider: null,
      liveSyncReady: false,
    });
    expect(await noPort.verifyRecord(created.id)).toMatchObject({
      adapterMode: "unconfigured",
      status: "unconfigured",
      verified: false,
      inSync: false,
      plannedActiveIps: [EDGE_IP_1, EDGE_IP_2],
      remoteIps: [],
      diff: { toCreate: [EDGE_IP_1, EDGE_IP_2], toUpdate: [], toDelete: [], unchanged: [] },
    });

    const customPort: DnsRecordSyncPort = {
      syncARecords: async () => undefined,
    };
    const withCustom = new EdgeDnsFailoverService(dbClient, makeNodeRouter(connected), customPort);
    expect(await withCustom.getAdapterStatus()).toEqual({
      adapterMode: "custom",
      provider: null,
      liveSyncReady: true,
    });
    expect(await withCustom.verifyRecord(created.id)).toMatchObject({
      adapterMode: "custom",
      status: "custom",
      verified: true,
      inSync: false,
      plannedActiveIps: [EDGE_IP_1, EDGE_IP_2],
      remoteIps: [EDGE_IP_1],
      diff: { toCreate: [EDGE_IP_2], toUpdate: [], toDelete: [], unchanged: [EDGE_IP_1] },
    });

    await expect(withCustom.verifyRecord("dfr_missing")).rejects.toBeInstanceOf(ControlPlaneError);
  });
});

describe("EdgeDnsReconcilerService", () => {
  let dbClient: DatabaseClient;
  let clusterId: string;
  let connectedHosts: Set<string>;
  let nowMs: number;
  let syncCalls: Array<{ hostname: string; ips: string[]; ttlSeconds: number }>;
  let nextSyncError: Error | null;
  let reconciler: EdgeDnsReconcilerService;
  let failoverService: EdgeDnsFailoverService;
  let recordId: string;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db);
    const cluster = await createCluster(dbClient.db, {
      slug: "reconciler-test",
      name: "Reconciler Test Cluster",
    });
    clusterId = cluster.id;
    await seedTwoRemoteEdgeNodes(dbClient, clusterId);

    connectedHosts = new Set(["hst_edge_1", "hst_edge_2"]);
    nowMs = Date.parse("2026-12-19T08:00:00.000Z");
    syncCalls = [];
    nextSyncError = null;

    const port: DnsRecordSyncPort = {
      getAdapterStatus: async () => ({
        adapterMode: "live",
        provider: "cloudflare",
        liveSyncReady: true,
      }),
      syncARecords: async (hostname, ips, ttlSeconds) => {
        syncCalls.push({ hostname, ips: [...ips], ttlSeconds });
        if (nextSyncError) {
          throw nextSyncError;
        }
        return {
          providerRecordIds: Object.fromEntries(ips.map((ip, idx) => [ip, `rec_${String(idx)}`])),
        };
      },
    };

    failoverService = new EdgeDnsFailoverService(dbClient, makeNodeRouter(connectedHosts), port);
    reconciler = new EdgeDnsReconcilerService(dbClient, failoverService, undefined, {
      minSyncIntervalMs: 10_000,
      nowMs: () => nowMs,
    });

    const created = await failoverService.upsertRecord({
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "ha.example.test",
      mode: "managed-multi-a",
      ttlSeconds: 30,
    });
    recordId = created.id;
    syncCalls.length = 0;
  });

  afterEach(async () => {
    await reconciler.stop();
    await dbClient.close();
  });

  it("reports current reachability separately from the retained publication", async () => {
    const [published] = await failoverService.listRecords({ clusterId });
    const retained = { activeIps: [EDGE_IP_1, EDGE_IP_2], lastSyncedAt: published?.lastSyncedAt };

    connectedHosts.clear();
    expect((await reconciler.reconcileAllClusters()).skippedAllDown).toBe(1);
    const [down] = await failoverService.listRecords({ clusterId });
    expect(down).toMatchObject({
      ...retained,
      healthStatus: "down",
      healthyEdgeCount: 0,
      distinctFaultDomains: 0,
      slaNotice: expect.stringContaining("no healthy"),
    });

    connectedHosts.add("hst_edge_1");
    const [recovering] = await failoverService.listRecords({ clusterId });
    expect(recovering).toMatchObject({
      ...retained,
      healthStatus: "degraded",
      healthyEdgeCount: 1,
      slaNotice: expect.stringContaining("only 1 healthy"),
    });
    expect(syncCalls).toHaveLength(0);
  });

  it("skips sync when activeIps are unchanged", async () => {
    const summary = await reconciler.reconcileAllClusters();
    expect(summary).toEqual({
      evaluated: 1,
      synced: 0,
      skippedUnchanged: 1,
      skippedCooldown: 0,
      skippedAllDown: 0,
      errors: 0,
    });
    expect(syncCalls).toHaveLength(0);

    const status = EdgeDnsFailoverStatusDtoSchema.parse(await reconciler.getStatus());
    expect(status.lastReconcileAt).toBe(new Date(nowMs).toISOString());
    expect(status.recentEvents).toHaveLength(0);
  });

  it("syncs immediately on disconnect and applies anti-flapping cooldown until elapsed", async () => {
    connectedHosts.delete("hst_edge_1");

    const first = await reconciler.reconcileAllClusters();
    expect(first).toEqual({
      evaluated: 1,
      synced: 1,
      skippedUnchanged: 0,
      skippedCooldown: 0,
      skippedAllDown: 0,
      errors: 0,
    });
    expect(syncCalls).toEqual([
      { hostname: "ha.example.test", ips: [EDGE_IP_2], ttlSeconds: 30 },
    ]);

    // Edge reconnects within minSyncIntervalMs: skipped due to cooldown.
    connectedHosts.add("hst_edge_1");
    nowMs += 5_000;
    const cooled = await reconciler.reconcileAllClusters();
    expect(cooled).toEqual({
      evaluated: 1,
      synced: 0,
      skippedUnchanged: 0,
      skippedCooldown: 1,
      skippedAllDown: 0,
      errors: 0,
    });
    expect(syncCalls).toHaveLength(1);

    // Once cooldown expires, both IPs are restored cleanly.
    nowMs += 5_000;
    const restored = await reconciler.reconcileAllClusters();
    expect(restored).toEqual({
      evaluated: 1,
      synced: 1,
      skippedUnchanged: 0,
      skippedCooldown: 0,
      skippedAllDown: 0,
      errors: 0,
    });
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[1]?.ips).toEqual([EDGE_IP_1, EDGE_IP_2]);

    const status = await reconciler.getStatus();
    expect(status.lastAutoSyncError).toBeNull();
    expect(status.recentEvents[0]).toMatchObject({
      recordId,
      hostname: "ha.example.test",
      outcome: "synced",
      previousIps: [EDGE_IP_2],
      activeIps: [EDGE_IP_1, EDGE_IP_2],
      error: null,
    });
  });

  it("preserves existing DNS records when all edges appear down and deduplicates skipped-all-down events", async () => {
    connectedHosts.clear();

    const first = await reconciler.reconcileAllClusters();
    const second = await reconciler.reconcileAllClusters();
    expect(first.skippedAllDown).toBe(1);
    expect(second.skippedAllDown).toBe(1);
    expect(syncCalls).toHaveLength(0);

    const stored = await findDnsFailoverRecordById(dbClient.db, recordId);
    expect(stored?.activeIps).toEqual([EDGE_IP_1, EDGE_IP_2]);

    const status = await reconciler.getStatus();
    expect(status.recentEvents).toHaveLength(1);
    expect(status.recentEvents[0]).toMatchObject({
      recordId,
      outcome: "skipped-all-down",
      previousIps: [EDGE_IP_1, EDGE_IP_2],
      activeIps: [EDGE_IP_1, EDGE_IP_2],
      error: null,
    });
  });

  it("keeps the previous publication on manual sync and save with no healthy edges", async () => {
    const before = await findDnsFailoverRecordById(dbClient.db, recordId);
    connectedHosts.clear();
    const manual = await failoverService.syncRecord(recordId);
    const input = {
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "ha.example.test",
      mode: "managed-multi-a" as const,
      ttlSeconds: 60,
    };
    const saved = await failoverService.upsertRecord(input);
    for (const result of [manual, saved]) {
      expect(result.activeIps).toEqual([EDGE_IP_1, EDGE_IP_2]);
      expect(result.lastSyncedAt).toBe(before?.lastSyncedAt?.toISOString());
      expect(result.lastError).toContain("no healthy");
    }
    const after = await findDnsFailoverRecordById(dbClient.db, recordId);
    expect(after?.providerRecordIds).toEqual(before?.providerRecordIds);
    const fresh = await failoverService.upsertRecord({ ...input, hostname: "new.example.test" });
    expect(fresh.lastSyncedAt).toBeNull();
    expect(syncCalls).toHaveLength(0);

    connectedHosts.add("hst_edge_1");
    connectedHosts.add("hst_edge_2");
    expect((await reconciler.reconcileAllClusters()).synced).toBe(2);
    expect(syncCalls).toContainEqual({
      hostname: input.hostname,
      ips: [EDGE_IP_1, EDGE_IP_2],
      ttlSeconds: 60,
    });
  });

  it("skips a plan that loses its last edge between evaluation and sync", async () => {
    connectedHosts.delete("hst_edge_1");
    const evaluated = await failoverService.evaluateClusterRecords(clusterId);
    vi.spyOn(failoverService, "evaluateClusterRecords").mockResolvedValueOnce(evaluated);
    connectedHosts.clear();

    expect(await reconciler.reconcileAllClusters()).toMatchObject({
      skippedAllDown: 1,
      synced: 0,
      errors: 0,
    });
    expect(syncCalls).toHaveLength(0);
    expect((await reconciler.getStatus()).recentEvents[0]?.outcome).toBe("skipped-all-down");
    connectedHosts.add("hst_edge_2");
    expect((await reconciler.reconcileAllClusters()).synced).toBe(1);
    expect(syncCalls[0]?.ips).toEqual([EDGE_IP_2]);
  });

  it("retries records with lastError after cooldown and clears lastError on success", async () => {
    nextSyncError = new Error("temporary provider outage");
    connectedHosts.delete("hst_edge_1");

    const failed = await reconciler.reconcileCluster(clusterId);
    expect(failed.errors).toBe(1);
    expect((await findDnsFailoverRecordById(dbClient.db, recordId))?.lastError).toBe(
      "temporary provider outage",
    );

    const statusAfterError = await reconciler.getStatus();
    expect(statusAfterError.lastAutoSyncError).toBe("temporary provider outage");
    expect(statusAfterError.recentEvents[0]?.outcome).toBe("error");

    // Provider recovers; cooldown blocks immediate retry, then next tick succeeds and clears lastError.
    nextSyncError = null;
    nowMs += 4_000;
    expect((await reconciler.reconcileCluster(clusterId)).skippedCooldown).toBe(1);

    nowMs += 6_000;
    const recovered = await reconciler.reconcileCluster(clusterId);
    expect(recovered.synced).toBe(1);
    const stored = await findDnsFailoverRecordById(dbClient.db, recordId);
    expect(stored?.lastError).toBeNull();
    expect(stored?.activeIps).toEqual([EDGE_IP_2]);
    expect((await reconciler.getStatus()).lastAutoSyncError).toBeNull();
  });

  it("delegates reconcileHost to the host cluster and ignores unknown hosts", async () => {
    connectedHosts.delete("hst_edge_2");
    const unknown = await reconciler.reconcileHost("hst_does_not_exist");
    expect(unknown.evaluated).toBe(0);

    const known = await reconciler.reconcileHost("hst_edge_2");
    expect(known.synced).toBe(1);
    expect(syncCalls[0]?.ips).toEqual([EDGE_IP_1]);
  });

  it("enforces leader election under loop:edge-dns-reconciler before reconciling", async () => {
    const leader = new ControlPlaneLeaderService(dbClient, {
      enabled: true,
      holderId: "cp-reconciler-node-a",
    });
    const leaderReconciler = new EdgeDnsReconcilerService(dbClient, failoverService, leader, {
      minSyncIntervalMs: 10_000,
      nowMs: () => nowMs,
    });

    connectedHosts.delete("hst_edge_1");
    await acquireOrRenewControlPlaneLease(dbClient.db, {
      leaseKey: "loop:edge-dns-reconciler",
      holderId: "cp-other-leader",
      ttlMs: 60_000,
    });

    try {
      const denied = await leaderReconciler.reconcileAllClusters();
      expect(denied.evaluated).toBe(0);
      expect(syncCalls).toHaveLength(0);
      expect((await leaderReconciler.getStatus()).lastReconcileAt).toBeNull();

      await releaseControlPlaneLease(dbClient.db, "loop:edge-dns-reconciler", "cp-other-leader");

      const acquired = await leaderReconciler.reconcileAllClusters();
      expect(acquired.synced).toBe(1);
      expect(syncCalls).toHaveLength(1);
      const lastReconcileBeforeTick = (await leaderReconciler.getStatus()).lastReconcileAt;

      // Re-take the lease under another holder and confirm a background tick also skips reconciliation.
      await releaseControlPlaneLease(dbClient.db, "loop:edge-dns-reconciler", leader.holderId);
      await acquireOrRenewControlPlaneLease(dbClient.db, {
        leaseKey: "loop:edge-dns-reconciler",
        holderId: "cp-other-leader",
        ttlMs: 60_000,
      });
      connectedHosts.add("hst_edge_1");
      connectedHosts.delete("hst_edge_2");
      nowMs += 20_000;
      let tickAttempted!: () => void;
      const tickDone = new Promise<void>((resolve) => {
        tickAttempted = resolve;
      });
      const origRunIfLeader = leader.runIfLeader.bind(leader);
      const runSpy = vi
        .spyOn(leader, "runIfLeader")
        .mockImplementationOnce(async (leaseKey, ttlMs, fn) => {
          const result = await origRunIfLeader(leaseKey, ttlMs, fn);
          tickAttempted();
          return result;
        });

      leaderReconciler.startBackgroundLoop(15);
      await tickDone;
      await leaderReconciler.stop();
      expect(runSpy).toHaveBeenCalledWith(
        "loop:edge-dns-reconciler",
        expect.any(Number),
        expect.any(Function),
      );
      expect(syncCalls).toHaveLength(1);
      expect((await leaderReconciler.getStatus()).lastReconcileAt).toBe(lastReconcileBeforeTick);
      runSpy.mockRestore();
    } finally {
      await leaderReconciler.stop();
      await leader.releaseAll();
    }
  });

  it("starts and cleanly stops the background loop while draining in-flight ticks", async () => {
    let releaseSync!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      const original = failoverService.syncRecord.bind(failoverService);
      vi.spyOn(failoverService, "syncRecord").mockImplementation(async (id) => {
        resolve();
        await new Promise<void>((r) => {
          releaseSync = r;
        });
        return original(id);
      });
    });

    connectedHosts.delete("hst_edge_1");
    reconciler.startBackgroundLoop(20);
    const activeStatus = await reconciler.getStatus();
    expect(activeStatus.autoSyncEnabled).toBe(true);
    expect(activeStatus.intervalMs).toBe(20);

    await syncStarted;

    let stopResolved = false;
    const stopPromise = reconciler.stop().then(() => {
      stopResolved = true;
    });

    await Promise.resolve();
    expect(stopResolved).toBe(false);

    releaseSync();
    await stopPromise;

    const stoppedStatus = await reconciler.getStatus();
    expect(stoppedStatus.autoSyncEnabled).toBe(false);
    expect(stoppedStatus.intervalMs).toBeNull();
  });

  it("short-circuits reconcile calls after stop() and drains in-flight reconcileHost DB queries", async () => {
    const leader = new ControlPlaneLeaderService(dbClient, {
      enabled: true,
      holderId: "cp-stop-test",
    });
    const guardedReconciler = new EdgeDnsReconcilerService(dbClient, failoverService, leader, {
      minSyncIntervalMs: 10_000,
      nowMs: () => nowMs,
    });

    let releaseHostQuery!: () => void;
    let hostQueryStarted!: () => void;
    const hostQueryInFlight = new Promise<void>((resolve) => {
      hostQueryStarted = resolve;
    });
    const origSelect = dbClient.db.select.bind(dbClient.db);
    const selectSpy = vi.spyOn(dbClient.db, "select").mockImplementation((...args: Parameters<typeof origSelect>) => {
      const builder = origSelect(...args);
      const origFrom = builder.from.bind(builder);
      builder.from = ((table: Parameters<typeof origFrom>[0]) => {
        const fromResult = origFrom(table);
        const origWhere = fromResult.where.bind(fromResult);
        fromResult.where = ((condition: Parameters<typeof origWhere>[0]) => {
          const whereResult = origWhere(condition);
          const origLimit = whereResult.limit.bind(whereResult);
          whereResult.limit = ((n: number) => {
            const p = origLimit(n);
            return new Promise((resolve, reject) => {
              hostQueryStarted();
              void (async () => {
                await new Promise<void>((r) => {
                  releaseHostQuery = r;
                });
                p.then(resolve, reject);
              })();
            }) as unknown as ReturnType<typeof origLimit>;
          }) as typeof whereResult.limit;
          return whereResult;
        }) as typeof fromResult.where;
        return fromResult;
      }) as typeof builder.from;
      return builder;
    });
    const leaderSpy = vi.spyOn(leader, "runIfLeader");

    connectedHosts.delete("hst_edge_1");
    const hostRun = guardedReconciler.reconcileHost("hst_edge_1");
    await hostQueryInFlight;

    let stopResolved = false;
    const stopPromise = guardedReconciler.stop().then(() => {
      stopResolved = true;
    });

    await Promise.resolve();
    expect(stopResolved).toBe(false);

    releaseHostQuery();
    await stopPromise;
    expect(await hostRun).toEqual({
      evaluated: 0,
      synced: 0,
      skippedUnchanged: 0,
      skippedCooldown: 0,
      skippedAllDown: 0,
      errors: 0,
    });
    expect(leaderSpy).not.toHaveBeenCalled();

    selectSpy.mockClear();
    leaderSpy.mockClear();

    const empty = {
      evaluated: 0,
      synced: 0,
      skippedUnchanged: 0,
      skippedCooldown: 0,
      skippedAllDown: 0,
      errors: 0,
    };
    expect(await guardedReconciler.reconcileHost("hst_edge_1")).toEqual(empty);
    expect(await guardedReconciler.reconcileCluster(clusterId)).toEqual(empty);
    expect(await guardedReconciler.reconcileAllClusters()).toEqual(empty);
    expect(selectSpy).not.toHaveBeenCalled();
    expect(leaderSpy).not.toHaveBeenCalled();

    selectSpy.mockRestore();
    leaderSpy.mockRestore();
    await leader.releaseAll();
  });

  it("preserves lastAutoSyncError when an earlier record fails and a later record succeeds in the same pass", async () => {
    const secondRecord = await failoverService.upsertRecord({
      clusterId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "zz-second.example.test",
      mode: "managed-multi-a",
      ttlSeconds: 30,
    });
    syncCalls.length = 0;

    // Make the first record (by hostname order) fail while the second record succeeds.
    const failingFirstId = recordId;
    const originalSync = failoverService.syncRecord.bind(failoverService);
    vi.spyOn(failoverService, "syncRecord").mockImplementation(async (id) => {
      if (id === failingFirstId) {
        return {
          ...(await originalSync(id)),
          lastError: "first record provider failure",
        };
      }
      return originalSync(id);
    });

    connectedHosts.delete("hst_edge_1");
    const summary = await reconciler.reconcileCluster(clusterId);
    expect(summary.evaluated).toBe(2);
    expect(summary.errors).toBe(1);
    expect(summary.synced).toBe(1);

    const status = await reconciler.getStatus();
    expect(status.lastAutoSyncError).toBe("first record provider failure");
    expect(secondRecord.id).not.toBe(failingFirstId);
  });
});
