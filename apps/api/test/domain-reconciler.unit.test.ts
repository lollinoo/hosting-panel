import {
  allocateHostTransactional,
  appStackComponents,
  appStackDomains,
  appStacks,
  appTemplates,
  appTemplateVersions,
  clusters,
  createDatabaseClient,
  createSiteTransactional,
  domains,
  ensurePresetRolesAndPermissions,
  ensureWordpressTemplate,
  eq,
  hosts,
  organizations,
  platformInstallations,
  type DatabaseClient,
} from "@hosting-panel/database";
import type { CertificateStatusReport, DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppStackObserverService } from "../src/app-stacks/app-stack-observer.service.js";
import type { MailRelayService } from "../src/mail/mail-relay.service.js";
import type { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { DnsLookup } from "../src/sites/dns-check.js";
import { DomainReconcilerService } from "../src/sites/domain-reconciler.service.js";
import { SiteDomainsService } from "../src/sites/site-domains.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

// Issue #297: the loop that checks site addresses runs one pass at a time. A pass that outlasts the interval is followed
// by one more pass, not by one per tick, and a shutdown does not run a pass that never started. A pass with no site
// still asks the proxy's store for the certificate state, and that call is what these tests count.
describe("DomainReconcilerService passes", () => {
  let client: DatabaseClient;
  /** The `failuresSince` of every certificate read, in the order the reads started. */
  let reads: string[];
  /** A promise it returns holds the read until it settles. */
  let hold: Promise<void> | null;
  const report: CertificateStatusReport = { acmeEnabled: true, trusted: true, readable: true, certificates: [], failures: [] };

  const executor = {
    getCertificateStatus: (req: { failuresSince: string }) => {
      reads.push(req.failuresSince);
      return hold ? hold.then(() => report) : Promise.resolve(report);
    },
  } as unknown as DockerExecutorPort;
  const dns: DnsLookup = { lookup: () => Promise.resolve({ a: [], aaaa: [] }) };

  const reconciler = () =>
    new DomainReconcilerService(
      client,
      executor,
      dns,
      { runtimeBackend: "local-simulator", domainReconcileIntervalMs: null } as ControlPlaneRuntimeConfig,
      { triggerAsync: vi.fn() } as unknown as OutboxWorkerService,
    );
  /** Holds the next certificate read until `release` runs; later reads are not held. */
  const holdFirstRead = () => {
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = () => {
        hold = null;
        resolve();
      };
    });
    return release;
  };

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
  }, 120_000);

  beforeEach(() => {
    reads = [];
    hold = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await client.close();
  });

  it("a pass that runs long is followed by one pass, not one per tick", async () => {
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const ticks = [r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce()];
    release();
    await Promise.all([running, ...ticks]);

    expect(reads).toHaveLength(2);
  });

  it("a request for one site waits for the running pass and one waiting pass, not for every tick", async () => {
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const ticks = [r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce()];
    let readsWhenDone = 0;
    const request = r.reconcileSite("site_none", new Date()).then(() => {
      readsWhenDone = reads.length;
    });
    release();
    await Promise.all([running, ...ticks, request]);

    // The running pass, the one that waited, then the request.
    expect(readsWhenDone).toBe(3);
    expect(reads).toHaveLength(3);
  });

  it("a stop while a pass waits does not run the waiting pass", async () => {
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const waiting = r.reconcileOnce();
    const stopping = r.stop();
    release();
    await Promise.all([running, waiting, stopping]);

    expect(reads).toHaveLength(1);
  });

  it("a pass takes the time it starts at, not the time it was queued at", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const queuedAt = new Date("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(queuedAt);
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    const waiting = r.reconcileOnce();

    const startsAt = new Date(queuedAt.getTime() + 5 * 60_000);
    vi.setSystemTime(startsAt);
    release();
    await Promise.all([running, waiting]);

    // With no certificate order open, the read looks back over the failure window: ten minutes before the pass's clock.
    const windowStart = (at: Date) => new Date(at.getTime() - 10 * 60_000);
    // `vi.waitFor` moves the faked clock a few milliseconds while it polls.
    expect(Date.parse(reads[0]!) - windowStart(queuedAt).getTime()).toBeLessThan(1000);
    expect(reads[1]).toBe(windowStart(startsAt).toISOString());
  });

  it("a pass given a time keeps it", async () => {
    const at = new Date("2026-12-01T10:00:00.000Z");

    await reconciler().reconcileOnce(at);

    expect(reads).toEqual([new Date(at.getTime() - 10 * 60_000).toISOString()]);
  });
});

describe("DNS target & serverIpv4 resolution for worker-only hosts and Multi-Edge clusters", () => {
  let client: DatabaseClient;
  const report: CertificateStatusReport = { acmeEnabled: true, trusted: true, readable: true, certificates: [], failures: [] };
  const executor = {
    getCertificateStatus: async () => report,
  } as unknown as DockerExecutorPort;
  const mailRelay = {
    customerView: async () => ({ configured: false, senderAddress: null, state: "unconfigured" }),
  } as unknown as MailRelayService;
  const runtimeCfg = { runtimeBackend: "local-simulator", domainReconcileIntervalMs: null } as ControlPlaneRuntimeConfig;
  const outbox = { triggerAsync: vi.fn() } as unknown as OutboxWorkerService;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    const db = client.db;
    await ensurePresetRolesAndPermissions(db);
    await ensureWordpressTemplate(db);
    await db.insert(platformInstallations).values({ id: "inst_dns_edge", name: "DNS Edge Test" });
    await db.insert(organizations).values({
      id: "org_dns_edge",
      platformInstallationId: "inst_dns_edge",
      name: "DNS Edge Org",
      slug: "dns-edge-org",
      status: "active",
    });
    await db.insert(clusters).values([
      { id: "cls_multi_edge", name: "Multi-Edge Cluster", slug: "multi-edge", wireguardCidr: "10.88.0.0/24" },
      { id: "cls_single_c", name: "Single-Node C", slug: "single-c", wireguardCidr: "10.89.0.0/24" },
    ]);
    await db.insert(hosts).values([
      {
        id: "hst_edge_1",
        platformInstallationId: "inst_dns_edge",
        clusterId: "cls_multi_edge",
        name: "Edge 1",
        hostname: "edge-1.dns.test",
        ipv4Address: "198.51.100.10",
        publicIpv4: "198.51.100.10",
        status: "ready",
        hostingMode: "dedicated",
        nodeRoles: ["control-plane", "edge"],
        transportMode: "local-uds",
        networkExposure: "public-direct",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_edge_2",
        platformInstallationId: "inst_dns_edge",
        clusterId: "cls_multi_edge",
        name: "Edge 2",
        hostname: "edge-2.dns.test",
        ipv4Address: "203.0.113.20",
        publicIpv4: "203.0.113.20",
        status: "ready",
        hostingMode: "dedicated",
        nodeRoles: ["edge"],
        transportMode: "remote-outbound",
        networkExposure: "public-direct",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_worker_pub",
        platformInstallationId: "inst_dns_edge",
        clusterId: "cls_multi_edge",
        name: "Public Worker",
        hostname: "worker-pub.dns.test",
        ipv4Address: "203.0.113.50",
        publicIpv4: "203.0.113.50",
        status: "ready",
        hostingMode: "dedicated",
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        networkExposure: "public-direct",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_single_c",
        platformInstallationId: "inst_dns_edge",
        clusterId: "cls_single_c",
        name: "Single Node",
        hostname: "single.dns.test",
        ipv4Address: "192.0.2.42",
        publicIpv4: null,
        status: "ready",
        hostingMode: "dedicated",
        nodeRoles: ["control-plane", "edge", "worker", "data"],
        transportMode: "local-uds",
        networkExposure: "public-direct",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
    ]);
    await db.insert(appTemplates).values({
      id: "tpl_dns_edge",
      slug: "dns-edge-tpl",
      name: "DNS Edge App",
      category: "web",
    });
    await db.insert(appTemplateVersions).values({
      id: "tpv_dns_edge",
      templateId: "tpl_dns_edge",
      versionNumber: 1,
      source: "specVersion: 1",
      specVersion: 1,
      compiledSchema: {},
      specHash: "0".repeat(64),
    });
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("resolves cluster Edge IPv4(s) for public-direct worker-only hosts and Multi-Edge clusters while preserving single-node Topology C", async () => {
    const db = client.db;
    const allocWorker = await allocateHostTransactional(db, {
      hostId: "hst_worker_pub",
      organizationId: "org_dns_edge",
      hostingMode: "dedicated",
    });
    const allocEdge1 = await allocateHostTransactional(db, {
      hostId: "hst_edge_1",
      organizationId: "org_dns_edge",
      hostingMode: "dedicated",
    });
    const allocSingle = await allocateHostTransactional(db, {
      hostId: "hst_single_c",
      organizationId: "org_dns_edge",
      hostingMode: "dedicated",
    });

    const workerSite = await createSiteTransactional(db, {
      organizationId: "org_dns_edge",
      hostAllocationId: allocWorker.allocation.id,
      name: "Worker Pub Site",
      slug: "worker-pub-site",
      siteType: "wordpress",
      phpVersion: "8.3",
      initialDomain: "worker-pub.example.test",
      initialDomainStatus: "active",
    });
    const edge1Site = await createSiteTransactional(db, {
      organizationId: "org_dns_edge",
      hostAllocationId: allocEdge1.allocation.id,
      name: "Edge 1 Site",
      slug: "edge-1-site",
      siteType: "wordpress",
      phpVersion: "8.3",
      initialDomain: "edge-site.example.test",
      initialDomainStatus: "active",
    });
    const singleSite = await createSiteTransactional(db, {
      organizationId: "org_dns_edge",
      hostAllocationId: allocSingle.allocation.id,
      name: "Single Site",
      slug: "single-site",
      siteType: "wordpress",
      phpVersion: "8.3",
      initialDomain: "single.example.test",
      initialDomainStatus: "active",
    });

    await db.insert(appStacks).values([
      {
        id: "stk_worker_pub",
        organizationId: "org_dns_edge",
        hostAllocationId: allocWorker.allocation.id,
        templateId: "tpl_dns_edge",
        templateVersionId: "tpv_dns_edge",
        name: "Worker Stack",
        status: "running",
      },
      {
        id: "stk_single_c",
        organizationId: "org_dns_edge",
        hostAllocationId: allocSingle.allocation.id,
        templateId: "tpl_dns_edge",
        templateVersionId: "tpv_dns_edge",
        name: "Single Stack",
        status: "running",
      },
    ]);
    await db.insert(appStackComponents).values([
      { stackId: "stk_worker_pub", organizationId: "org_dns_edge", componentKey: "web" },
      { stackId: "stk_single_c", organizationId: "org_dns_edge", componentKey: "web" },
    ]);
    await db.insert(appStackDomains).values([
      {
        id: "asd_worker_multi",
        stackId: "stk_worker_pub",
        organizationId: "org_dns_edge",
        componentKey: "web",
        internalPort: 80,
        hostname: "app-multi.example.test",
        status: "active",
      },
      {
        id: "asd_worker_own",
        stackId: "stk_worker_pub",
        organizationId: "org_dns_edge",
        componentKey: "web",
        internalPort: 80,
        hostname: "app-worker-ip.example.test",
        status: "active",
      },
      {
        id: "asd_single_c",
        stackId: "stk_single_c",
        organizationId: "org_dns_edge",
        componentKey: "web",
        internalPort: 80,
        hostname: "app-single.example.test",
        status: "active",
      },
    ]);

    const dnsRecords: Record<string, string[]> = {
      "worker-pub.example.test": ["198.51.100.10", "203.0.113.20"],
      "edge-site.example.test": ["198.51.100.10"],
      "single.example.test": ["192.0.2.42"],
      "app-multi.example.test": ["198.51.100.10", "203.0.113.20"],
      "app-worker-ip.example.test": ["203.0.113.50"],
      "app-single.example.test": ["192.0.2.42"],
    };
    const dns: DnsLookup = { lookup: async (host) => ({ a: dnsRecords[host] ?? [], aaaa: [] }) };
    const reconciler = new DomainReconcilerService(client, executor, dns, runtimeCfg, outbox);
    const domainsService = new SiteDomainsService(client, executor, reconciler, mailRelay);
    const observer = new AppStackObserverService(client, executor, dns, runtimeCfg, outbox);

    // SiteDomainsService returns Edge IP (NOT worker's publicIpv4 203.0.113.50) and keeps single-node IP.
    const workerDto = await domainsService.list(workerSite.site.id, "org_dns_edge");
    expect(workerDto.serverIpv4).toBe("198.51.100.10");
    const singleDto = await domainsService.list(singleSite.site.id, "org_dns_edge");
    expect(singleDto.serverIpv4).toBe("192.0.2.42");

    // DomainReconcilerService: Multi-A [Edge1, Edge2] -> ok, single-Edge [Edge1] -> ok, single-node -> ok
    await reconciler.reconcileSite(workerSite.site.id, new Date(), { forceDnsCheck: true });
    await reconciler.reconcileSite(edge1Site.site.id, new Date(), { forceDnsCheck: true });
    await reconciler.reconcileSite(singleSite.site.id, new Date(), { forceDnsCheck: true });

    const [workerDom] = await db.select().from(domains).where(eq(domains.id, workerSite.domain!.id));
    const [edge1Dom] = await db.select().from(domains).where(eq(domains.id, edge1Site.domain!.id));
    const [singleDom] = await db.select().from(domains).where(eq(domains.id, singleSite.domain!.id));
    expect(workerDom?.dnsStatus).toBe("ok");
    expect(edge1Dom?.dnsStatus).toBe("ok");
    expect(singleDom?.dnsStatus).toBe("ok");

    // Worker's own public IP must be rejected as points_elsewhere.
    dnsRecords["worker-pub.example.test"] = ["203.0.113.50"];
    await reconciler.reconcileSite(workerSite.site.id, new Date(), { forceDnsCheck: true });
    const [workerDomWrong] = await db.select().from(domains).where(eq(domains.id, workerSite.domain!.id));
    expect(workerDomWrong?.dnsStatus).toBe("points_elsewhere");

    // AppStackObserverService: Multi-Edge -> ok, worker publicIpv4 -> points_elsewhere, single-node -> ok
    await observer.reconcileStack("org_dns_edge", "stk_worker_pub", new Date(), {
      forceDnsIds: ["asd_worker_multi", "asd_worker_own"],
    });
    await observer.reconcileStack("org_dns_edge", "stk_single_c", new Date(), {
      forceDnsIds: ["asd_single_c"],
    });
    const [appMulti] = await db.select().from(appStackDomains).where(eq(appStackDomains.id, "asd_worker_multi"));
    const [appWorkerIp] = await db.select().from(appStackDomains).where(eq(appStackDomains.id, "asd_worker_own"));
    const [appSingle] = await db.select().from(appStackDomains).where(eq(appStackDomains.id, "asd_single_c"));
    expect(appMulti?.dnsStatus).toBe("ok");
    expect(appWorkerIp?.dnsStatus).toBe("points_elsewhere");
    expect(appSingle?.dnsStatus).toBe("ok");
  });
});
