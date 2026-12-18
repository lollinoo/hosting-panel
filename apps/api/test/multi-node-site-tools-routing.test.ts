import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyRequest } from "fastify";
import {
  WORDPRESS_IMPORT_KIND,
  WORDPRESS_SITE_TYPE,
  siteDatabasePrefix,
  type ManagedSiteDto,
  type NodeTunnelComponent,
} from "@hosting-panel/contracts";
import {
  adminTerminalSessions,
  allocateHostTransactional,
  auditEvents,
  bumpTlsDesiredGeneration,
  clusters,
  createDatabaseClient,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  domains,
  edgeTlsPublishState,
  encryptSecretAesGcm,
  enqueueOperationTransactional,
  ensurePresetRolesAndPermissions,
  ensureWordpressTemplate,
  eq,
  findTerminalSession,
  getSiteWordpressState,
  hostAgentHeartbeats,
  hostAllocations,
  hosts,
  insertTlsCertificateWithVersion,
  listSiteSftpUsers,
  openTerminalSession,
  operationSteps,
  operations,
  organizations,
  platformInstallations,
  saveSiteWordpressState,
  sites,
  siteSftpUsers,
  tlsCertificates,
  tlsCertificateVersions,
  tlsPublishState,
  transitionOperation,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  ExecutorIpcClientError,
  InMemoryDockerSimulatorAdapter,
} from "@hosting-panel/docker-executor";
import type {
  ApprovedServiceSpec,
  CertificateStatusReport,
  DockerExecutorPort,
  ManualTlsRequest,
  ManualTlsResult,
  SftpAccessApplyRequest,
  SiteDatabasesRequest,
  SiteDatabasesResult,
  SiteFilesRequest,
  SiteFilesResult,
  SiteJobRequest,
  SiteRoutesRequest,
  TerminalOpenRequest,
} from "@hosting-panel/executor-contracts";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { AuthzContextService, type AuthenticatedRequestContext } from "../src/auth/authz-context.service.js";
import { OidcService } from "../src/auth/oidc.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { SiteBackupsApplier } from "../src/backups/site-backups-applier.js";
import { SiteTlsApplier } from "../src/certificates/site-tls-applier.js";
import { enqueueSiteTlsOperation } from "../src/certificates/tls-assignment.js";
import { TlsPublishService } from "../src/certificates/tls-publish.service.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { MailRelayService } from "../src/mail/mail-relay.service.js";
import { createEphemeralControlPlaneIdentity } from "../src/nodes/control-plane-identity.js";
import { NodeRouterService } from "../src/nodes/node-router.service.js";
import { NodeTunnelHubService } from "../src/nodes/node-tunnel-hub.service.js";
import type { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { DnsLookup } from "../src/sites/dns-check.js";
import { DomainReconcilerService } from "../src/sites/domain-reconciler.service.js";
import { SiteDatabasesService, mapSiteDatabaseExecutorError, type SiteDatabaseActor } from "../src/sites/site-databases.service.js";
import {
  SiteDomainsApplier,
  enqueueSiteDomainsOperation,
} from "../src/sites/site-domains-applier.js";
import { SiteDomainsService } from "../src/sites/site-domains.service.js";
import { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import {
  SITE_FILES_ARCHIVE_STEPS,
  SiteFilesService,
  resolveSiteFilesServiceId,
  type SiteFilesActor,
} from "../src/sites/site-files.service.js";
import { SiteSftpService, type SftpAuditFn } from "../src/sites/site-sftp.service.js";
import {
  SITE_WORDPRESS_INSPECT_STEPS,
  SITE_WORDPRESS_UPDATE_STEPS,
  SiteWordpressApplier,
} from "../src/sites/site-wordpress-applier.js";
import {
  SITE_WORDPRESS_IMPORT_STEPS,
  SiteWordpressImportApplier,
} from "../src/sites/site-wordpress-import-applier.js";
import { SiteWordpressImportService } from "../src/sites/site-wordpress-import.service.js";
import { SiteWordpressService } from "../src/sites/site-wordpress.service.js";
import {
  AdminTerminalService,
  TERMINAL_OPEN_GRACE_MS,
} from "../src/terminal/admin-terminal.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { issueCert, issuePki } from "./fixtures/tls-certgen.js";

const MASTER_KEY = Buffer.alloc(32, 0x42);
const PKI = issuePki();
const ADMIN_TOTP_SECRET = "JBSWY3DPEHPK3PXP";

const b64 = (value: string | Buffer): string => Buffer.from(value).toString("base64");
const buildSimZip = (entries: readonly { p: string; d?: string }[]): Buffer =>
  Buffer.from(`HPSIMZIP\n${JSON.stringify(entries)}`, "utf8");
const WP_ZIP = buildSimZip([
  { p: "index.php", d: b64("<?php // imported index") },
  { p: "wp-load.php", d: b64("<?php // wp-load") },
  { p: "wp-includes/version.php", d: b64("<?php $wp_version = '6.9';") },
  { p: "wp-content/themes/neutral/style.css", d: b64("/* Theme Name: Neutral */") },
]);
const WP_DUMP = Buffer.from("CREATE TABLE wp_options (option_id int);\n", "utf8");

/**
 * Spy-wrapped in-memory simulator with controllable runtime availability so tests can
 * verify per-host routing and offline tunnel isolation against real `NodeRouterService`.
 */
class ControllableExecutor implements DockerExecutorPort {
  public readonly sim: InMemoryDockerSimulatorAdapter;
  public online = true;
  public certReportOverride: Partial<CertificateStatusReport> | null = null;
  public sftpPort = 2222;
  public sftpFingerprint: string;

  public readonly getCertificateStatusSpy = vi.fn<DockerExecutorPort["getCertificateStatus"]>();
  public readonly applySiteRoutesSpy = vi.fn<DockerExecutorPort["applySiteRoutes"]>();
  public readonly runSiteJobSpy = vi.fn<DockerExecutorPort["runSiteJob"]>();
  public readonly manualTlsSpy = vi.fn<(req: ManualTlsRequest) => Promise<unknown>>();
  public readonly siteFilesSpy = vi.fn<(req: SiteFilesRequest) => Promise<unknown>>();
  public readonly siteDatabasesSpy = vi.fn<(req: SiteDatabasesRequest) => Promise<unknown>>();
  public readonly applySftpAccessSpy = vi.fn<DockerExecutorPort["applySftpAccess"]>();
  public readonly getSftpStatusSpy = vi.fn<DockerExecutorPort["getSftpStatus"]>();
  public readonly openTerminalSpy = vi.fn<DockerExecutorPort["openTerminal"]>();
  public readonly writeTerminalSpy = vi.fn<DockerExecutorPort["writeTerminal"]>();
  public readonly readTerminalSpy = vi.fn<DockerExecutorPort["readTerminal"]>();
  public readonly closeTerminalSpy = vi.fn<DockerExecutorPort["closeTerminal"]>();
  public readonly listTerminalsSpy = vi.fn<DockerExecutorPort["listTerminals"]>();

  public constructor(public readonly label: string, sftpPort = 2222) {
    this.sim = new InMemoryDockerSimulatorAdapter();
    this.sftpPort = sftpPort;
    this.sftpFingerprint = `SHA256:${createHash("sha256").update(label).digest("base64").replace(/=+$/, "")}`;
    this.resetSpies();
  }

  public get isRuntimeAvailable(): boolean {
    return this.online;
  }

  public resetSpies(): void {
    this.getCertificateStatusSpy.mockReset();
    this.getCertificateStatusSpy.mockImplementation(async (req) => {
      const base = await this.sim.getCertificateStatus(req);
      return this.certReportOverride ? { ...base, ...this.certReportOverride } : base;
    });

    this.applySiteRoutesSpy.mockReset();
    this.applySiteRoutesSpy.mockImplementation((req: SiteRoutesRequest) => this.sim.applySiteRoutes(req));

    this.runSiteJobSpy.mockReset();
    this.runSiteJobSpy.mockImplementation((req: SiteJobRequest) => this.sim.runSiteJob(req));

    this.manualTlsSpy.mockReset();
    this.manualTlsSpy.mockImplementation((req: ManualTlsRequest) => this.sim.manualTls(req));

    this.siteFilesSpy.mockReset();
    this.siteFilesSpy.mockImplementation((req: SiteFilesRequest) => this.sim.siteFiles(req));

    this.siteDatabasesSpy.mockReset();
    this.siteDatabasesSpy.mockImplementation((req: SiteDatabasesRequest) => this.sim.siteDatabases(req));

    this.applySftpAccessSpy.mockReset();
    this.applySftpAccessSpy.mockImplementation((req: SftpAccessApplyRequest) => this.sim.applySftpAccess(req));

    this.getSftpStatusSpy.mockReset();
    this.getSftpStatusSpy.mockImplementation(async () => ({
      running: true,
      port: this.sftpPort,
      hostKeyFingerprint: this.sftpFingerprint,
    }));

    this.openTerminalSpy.mockReset();
    this.openTerminalSpy.mockImplementation((req: TerminalOpenRequest) => this.sim.openTerminal(req));

    this.writeTerminalSpy.mockReset();
    this.writeTerminalSpy.mockImplementation((req) => this.sim.writeTerminal(req));

    this.readTerminalSpy.mockReset();
    this.readTerminalSpy.mockImplementation((req) => this.sim.readTerminal(req));

    this.closeTerminalSpy.mockReset();
    this.closeTerminalSpy.mockImplementation((req) => this.sim.closeTerminal(req));

    this.listTerminalsSpy.mockReset();
    this.listTerminalsSpy.mockImplementation(() => this.sim.listTerminals());
  }

  public deployService: DockerExecutorPort["deployService"] = (spec) => this.sim.deployService(spec);
  public restartService: DockerExecutorPort["restartService"] = (id, secrets) => this.sim.restartService(id, secrets);
  public stopService: DockerExecutorPort["stopService"] = (id) => this.sim.stopService(id);
  public deleteService: DockerExecutorPort["deleteService"] = (id) => this.sim.deleteService(id);
  public getObservedState: DockerExecutorPort["getObservedState"] = (id, siteId) => this.sim.getObservedState(id, siteId);
  public runSiteJob: DockerExecutorPort["runSiteJob"] = (req) => this.runSiteJobSpy(req);
  public purgeSite: DockerExecutorPort["purgeSite"] = (siteId) => this.sim.purgeSite(siteId);
  public getServiceLogs: DockerExecutorPort["getServiceLogs"] = (id, tail) => this.sim.getServiceLogs(id, tail);
  public applySiteRoutes: DockerExecutorPort["applySiteRoutes"] = (req) => this.applySiteRoutesSpy(req);
  public getCertificateStatus: DockerExecutorPort["getCertificateStatus"] = (req) => this.getCertificateStatusSpy(req);
  public applyMailRelay: DockerExecutorPort["applyMailRelay"] = (req) => this.sim.applyMailRelay(req);
  public applyDnsProvider: DockerExecutorPort["applyDnsProvider"] = (req) => this.sim.applyDnsProvider(req);
  public getMailRelayStatus: DockerExecutorPort["getMailRelayStatus"] = (req) => this.sim.getMailRelayStatus(req);
  public sendTestMail: DockerExecutorPort["sendTestMail"] = (req) => this.sim.sendTestMail(req);
  public sendPanelMail: DockerExecutorPort["sendPanelMail"] = (req) => this.sim.sendPanelMail(req);
  public getPanelContainers: DockerExecutorPort["getPanelContainers"] = () => this.sim.getPanelContainers();
  public getPanelContainerLogs: DockerExecutorPort["getPanelContainerLogs"] = (req) => this.sim.getPanelContainerLogs(req);
  public openTerminal: DockerExecutorPort["openTerminal"] = (req) => this.openTerminalSpy(req);
  public writeTerminal: DockerExecutorPort["writeTerminal"] = (req) => this.writeTerminalSpy(req);
  public readTerminal: DockerExecutorPort["readTerminal"] = (req) => this.readTerminalSpy(req);
  public closeTerminal: DockerExecutorPort["closeTerminal"] = (req) => this.closeTerminalSpy(req);
  public listTerminals: DockerExecutorPort["listTerminals"] = () => this.listTerminalsSpy();
  public restartPanelContainer: DockerExecutorPort["restartPanelContainer"] = (req) => this.sim.restartPanelContainer(req);
  public applyPanelContainerPin: DockerExecutorPort["applyPanelContainerPin"] = (c) => this.sim.applyPanelContainerPin(c);
  public applySftpAccess: DockerExecutorPort["applySftpAccess"] = (req) => this.applySftpAccessSpy(req);
  public getSftpStatus: DockerExecutorPort["getSftpStatus"] = () => this.getSftpStatusSpy();
  public backups: DockerExecutorPort["backups"] = (req) => this.sim.backups(req);

  public async manualTls<R extends ManualTlsRequest>(req: R): Promise<ManualTlsResult<R["action"]>> {
    return (await this.manualTlsSpy(req)) as ManualTlsResult<R["action"]>;
  }

  public async siteFiles<R extends SiteFilesRequest>(req: R): Promise<SiteFilesResult<R["op"]>> {
    return (await this.siteFilesSpy(req)) as SiteFilesResult<R["op"]>;
  }

  public async siteDatabases<R extends SiteDatabasesRequest>(req: R): Promise<SiteDatabasesResult<R["op"]>> {
    return (await this.siteDatabasesSpy(req)) as SiteDatabasesResult<R["op"]>;
  }
}

/**
 * Real `NodeRouterService` with deterministic remote adapters backed by `ControllableExecutor`
 * so `resolveSiteHost`, `resolveHostExecutor`, `getExecutorForSite`, and `NODE_TUNNEL_OFFLINE`
 * run their exact production code paths against PGlite.
 */
class TestNodeRouterService extends NodeRouterService {
  public constructor(
    dbClient: DatabaseClient,
    localExecutor: DockerExecutorPort,
    private readonly remoteByHostId: ReadonlyMap<string, ControllableExecutor>,
  ) {
    const hub = new NodeTunnelHubService(createEphemeralControlPlaneIdentity());
    super(dbClient, localExecutor, new InMemoryHostSimulatorAdapter(), hub);
  }

  public override isTunnelConnected(hostId: string, _component?: NodeTunnelComponent): boolean {
    return this.remoteByHostId.get(hostId)?.online ?? false;
  }

  public override async getExecutorForHost(hostId: string): Promise<DockerExecutorPort> {
    const remote = this.remoteByHostId.get(hostId);
    if (remote) {
      return remote;
    }
    return super.getExecutorForHost(hostId);
  }
}

function createRuntimeConfig(): ControlPlaneRuntimeConfig {
  return {
    oidcIssuer: "https://auth.example.test",
    oidcAudience: "hosting-panel-api",
    enableDevOidc: false,
    runtimeBackend: "linux-systemd",
    secretsMasterKey: MASTER_KEY,
    jwtSigningKeyPem: null,
    autoProcessOutbox: false,
    sftpRetryIntervalMs: null,
    domainReconcileIntervalMs: null,
  };
}

function createMockRequest(): FastifyRequest {
  return {
    headers: { "user-agent": "vitest/multi-node" },
    ip: "127.0.0.1",
    id: `req_${randomUUID().slice(0, 8)}`,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as FastifyRequest;
}

describe("Wave 2B — Multi-node remote executor routing for site tools, domains, TLS, SFTP & terminal", () => {
  let dbClient: DatabaseClient;
  let db: HostingPanelDatabase;
  let config: ControlPlaneRuntimeConfig;
  let authz: AuthzContextService;
  let localExecutor: ControllableExecutor;
  let hostAExecutor: ControllableExecutor;
  let hostBExecutor: ControllableExecutor;
  let nodeRouter: TestNodeRouterService;

  const installationId = "inst_multinode_1";
  const orgId = "org_multinode_1";
  const adminUserId = "usr_admin_mn_1";
  const hostLocalId = "host_local_mn";
  const hostAId = "host_remote_a";
  const hostBId = "host_remote_b";

  let siteLocalId: string;
  let domainLocalId: string;
  let siteAId: string;
  let svcAId: string;
  let domainAId: string;
  let siteBId: string;
  let domainBId: string;

  let totpStepCounter = Math.floor(Date.now() / 30_000) + 100;

  function nextTotpCode(): string {
    totpStepCounter += 1;
    vi.setSystemTime(totpStepCounter * 30_000 + 5_000);
    return totpCodeAt(ADMIN_TOTP_SECRET, totpStepCounter);
  }

  function makeAuthContext(): AuthenticatedRequestContext {
    return {
      user: {
        id: adminUserId,
        email: "admin@multinode.test",
        name: "Multi-Node Admin",
        oidcSubject: "sub_admin_mn",
        status: "active",
        platformRole: "platform_admin",
      },
      memberships: [],
      grantedPermissionsByOrg: new Map(),
      supportSession: null,
    } as unknown as AuthenticatedRequestContext;
  }

  function makeActor(): SiteDatabaseActor {
    return {
      auth: makeAuthContext(),
      req: createMockRequest(),
    };
  }

  function makeFilesActor(): SiteFilesActor {
    return {
      id: adminUserId,
      ipAddress: "127.0.0.1",
      userAgent: "vitest/multi-node",
      requestId: `req_${randomUUID().slice(0, 8)}`,
    };
  }

  function makeManagedSiteDto(id: string, slug: string): ManagedSiteDto {
    return {
      id,
      organizationId: orgId,
      name: slug,
      slug,
      siteType: "wordpress",
      status: "ready",
      phpVersion: "8.3",
      siteUrl: `http://${slug}.example.test`,
      domain: `${slug}.example.test`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as ManagedSiteDto;
  }

  async function seedSite(
    executor: ControllableExecutor,
    allocId: string,
    slug: string,
    hostname: string,
  ): Promise<{ siteId: string; serviceInstanceId: string; domainId: string }> {
    const created = await createSiteTransactional(db, {
      organizationId: orgId,
      hostAllocationId: allocId,
      name: `Site ${slug}`,
      slug,
      siteType: "wordpress",
      phpVersion: "8.3",
      initialDomain: hostname,
      initialDomainStatus: "active",
    });
    await db
      .update(sites)
      .set({ status: "ready", siteUrl: `http://${hostname}` })
      .where(eq(sites.id, created.site.id));
    const svc = await createServiceWithRevisionTransactional(db, {
      siteId: created.site.id,
      organizationId: orgId,
      serviceTemplateId: WORDPRESS_SITE_TYPE.templateId,
      name: `${slug}-web`,
      desiredStatus: "running",
      configuration: {
        phpVersion: "8.3",
        exposeHttp: true,
        internalPort: 80,
      },
    });
    // Register the service container and WordPress files inside that host's simulator only.
    await executor.sim.deployService({
      serviceInstanceId: svc.service.id,
      siteId: created.site.id,
      organizationId: orgId,
      image: "wordpress:php8.3-apache",
      containerName: `hp_svc_${svc.service.id}`,
      env: {},
      portBindings: [],
      resourceLimits: null,
      internalPort: 80,
      exposeHttp: true,
      domains: [hostname],
      volumeMounts: [
        {
          volumeSuffix: WORDPRESS_SITE_TYPE.files.volumeSuffix,
          containerPath: WORDPRESS_SITE_TYPE.files.mountPath,
        },
      ],
    } as unknown as ApprovedServiceSpec);
    const dbPrefix = siteDatabasePrefix(created.site.id);
    await executor.sim.runSiteJob({
      jobId: `job_seed_db_${svc.service.id}`,
      kind: "db.provision",
      siteId: created.site.id,
      organizationId: orgId,
      serviceInstanceId: svc.service.id,
      params: { dbName: dbPrefix, dbUser: dbPrefix },
      resolvedSecrets: { HP_DB_PASSWORD: "a".repeat(64) },
    });
    return {
      siteId: created.site.id,
      serviceInstanceId: svc.service.id,
      domainId: created.domain!.id,
    };
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    db = dbClient.db;
    config = createRuntimeConfig();

    await ensurePresetRolesAndPermissions(db);
    await ensureWordpressTemplate(db);

    await db.insert(platformInstallations).values({
      id: installationId,
      name: "Multi-Node Test Panel",
    });

    await db.insert(organizations).values({
      id: orgId,
      platformInstallationId: installationId,
      name: "Multi-Node Org",
      slug: "multi-node-org",
      status: "active",
    });

    const totpEnvelope = encryptSecretAesGcm({
      plaintext: ADMIN_TOTP_SECRET,
      masterKey: MASTER_KEY,
      organizationId: "platform",
      siteId: null,
      secretKey: `totp:${adminUserId}`,
    });
    await db.insert(users).values({
      id: adminUserId,
      email: "admin@multinode.test",
      name: "Multi-Node Admin",
      platformRole: "infrastructure_admin",
      totpCiphertextBase64: totpEnvelope.ciphertextBase64,
      totpIvBase64: totpEnvelope.ivBase64,
      totpAuthTagBase64: totpEnvelope.authTagBase64,
      totpEnabledAt: new Date(),
    });

    await db.insert(hosts).values([
      {
        id: hostLocalId,
        platformInstallationId: installationId,
        name: "Local Control Plane",
        hostname: "panel.multinode.test",
        ipv4Address: "198.51.100.1",
        status: "ready",
        hostingMode: "dedicated",
        transportMode: "local-uds",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 8000,
        totalMemoryBytes: "17179869184",
        totalStorageBytes: "107374182400",
      },
      {
        id: hostAId,
        platformInstallationId: installationId,
        name: "Remote Worker A",
        hostname: "worker-a.multinode.test",
        ipv4Address: "198.51.100.11",
        status: "ready",
        hostingMode: "dedicated",
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 8000,
        totalMemoryBytes: "17179869184",
        totalStorageBytes: "107374182400",
      },
      {
        id: hostBId,
        platformInstallationId: installationId,
        name: "Remote Worker B",
        hostname: "worker-b.multinode.test",
        ipv4Address: "198.51.100.22",
        status: "ready",
        hostingMode: "dedicated",
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 8000,
        totalMemoryBytes: "17179869184",
        totalStorageBytes: "107374182400",
      },
    ]);

    const allocLocal = await allocateHostTransactional(db, {
      hostId: hostLocalId,
      organizationId: orgId,
      hostingMode: "dedicated",
    });
    const allocA = await allocateHostTransactional(db, {
      hostId: hostAId,
      organizationId: orgId,
      hostingMode: "dedicated",
    });
    const allocB = await allocateHostTransactional(db, {
      hostId: hostBId,
      organizationId: orgId,
      hostingMode: "dedicated",
    });

    localExecutor = new ControllableExecutor("local", 2220);
    hostAExecutor = new ControllableExecutor("host-a", 2221);
    hostBExecutor = new ControllableExecutor("host-b", 2222);

    const localSeed = await seedSite(localExecutor, allocLocal.allocation.id, "local-site", "local-site.example.test");
    siteLocalId = localSeed.siteId;
    domainLocalId = localSeed.domainId;

    const aSeed = await seedSite(hostAExecutor, allocA.allocation.id, "site-a", "site-a.example.test");
    siteAId = aSeed.siteId;
    svcAId = aSeed.serviceInstanceId;
    domainAId = aSeed.domainId;

    const bSeed = await seedSite(hostBExecutor, allocB.allocation.id, "site-b", "site-b.example.test");
    siteBId = bSeed.siteId;
    domainBId = bSeed.domainId;

    nodeRouter = new TestNodeRouterService(
      dbClient,
      localExecutor,
      new Map([
        [hostAId, hostAExecutor],
        [hostBId, hostBExecutor],
      ]),
    );

    const oidc = new OidcService(config, dbClient);
    authz = new AuthzContextService(dbClient, oidc);
  }, 120_000);

  beforeEach(async () => {
    vi.useRealTimers();
    localExecutor.online = true;
    hostAExecutor.online = true;
    hostBExecutor.online = true;
    localExecutor.certReportOverride = null;
    hostAExecutor.certReportOverride = null;
    hostBExecutor.certReportOverride = null;
    localExecutor.resetSpies();
    hostAExecutor.resetSpies();
    hostBExecutor.resetSpies();
    await db.delete(adminTerminalSessions);
    await db.delete(siteSftpUsers);
    await db.delete(operations);
    await db.delete(hostAgentHeartbeats);
    await db
      .update(domains)
      .set({
        certMode: "acme",
        manualCertificateVersionId: null,
        certStatus: "none",
        certProblem: null,
        certExpiresAt: null,
        certRequestedAt: null,
        certRetryAt: null,
        dnsStatus: "ok",
      });
    await db.delete(tlsCertificateVersions);
    await db.delete(tlsCertificates);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  // ---------------------------------------------------------------------------
  // 1. Domains: SiteDomainsApplier, SiteDomainsService, DomainReconcilerService
  // ---------------------------------------------------------------------------
  describe("Domains routing & offline isolation", () => {
    it("SiteDomainsApplier routes getCertificateStatus to Host A, delegates remote publishing to EdgeRouteReconciler (skipping worker-local applySiteRoutes), and fails with NODE_TUNNEL_OFFLINE when Host B is offline", async () => {
      const reconcileSiteSpy = vi.fn(async (_targetSiteId: string) => null);
      const mockEdgeReconciler = {
        reconcileSite: reconcileSiteSpy,
      } as unknown as import("../src/edge/edge-route-reconciler.service.js").EdgeRouteReconcilerService;
      const applier = new SiteDomainsApplier(dbClient, localExecutor, config, nodeRouter, mockEdgeReconciler);

      const enqueuedA = await enqueueSiteDomainsOperation(db, {
        organizationId: orgId,
        siteId: siteAId,
        targetHostId: hostAId,
      });
      expect(enqueuedA.operation.targetHostId).toBe(hostAId);
      await transitionOperation(db, enqueuedA.operation.id, "processing");

      await applier.apply(enqueuedA.operation);

      expect(hostAExecutor.getCertificateStatusSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();
      expect(reconcileSiteSpy).toHaveBeenCalledWith(siteAId);
      expect(localExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();
      expect(localExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();
      expect(hostBExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();

      // Offline Host B -> NODE_TUNNEL_OFFLINE
      hostBExecutor.online = false;
      const enqueuedB = await enqueueSiteDomainsOperation(db, {
        organizationId: orgId,
        siteId: siteBId,
        targetHostId: hostBId,
      });
      await transitionOperation(db, enqueuedB.operation.id, "processing");
      await expect(applier.apply(enqueuedB.operation)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
      });
      const [failedB] = await db.select().from(operations).where(eq(operations.id, enqueuedB.operation.id));
      expect(failedB?.status).toBe("failed");
      expect(failedB?.errorCode).toBe("NODE_TUNNEL_OFFLINE");
      expect(localExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();
    });

    it("SiteDomainsService.list reads acmeEnabled from the site's remote host and falls back to true when offline", async () => {
      const dns: DnsLookup = { lookup: async () => ({ a: ["198.51.100.11"], aaaa: [] }) };
      const outbox = { triggerAsync: vi.fn() } as unknown as OutboxWorkerService;
      const reconciler = new DomainReconcilerService(dbClient, localExecutor, dns, config, outbox, undefined, nodeRouter);
      const mailRelay = {
        customerView: async () => ({ configured: false, senderAddress: null, state: "unconfigured" }),
      } as unknown as MailRelayService;
      const service = new SiteDomainsService(dbClient, localExecutor, reconciler, mailRelay, nodeRouter);

      hostAExecutor.certReportOverride = { acmeEnabled: false };
      const dtoA = await service.list(siteAId, orgId);
      expect(dtoA.serverIpv4).toBe("198.51.100.11");
      expect(hostAExecutor.getCertificateStatusSpy).toHaveBeenCalledTimes(1);
      expect(localExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();

      // Offline Host B does not throw on list() and preserves fallback acmeEnabled=true
      hostBExecutor.online = false;
      const dtoB = await service.list(siteBId, orgId);
      expect(dtoB.serverIpv4).toBe("198.51.100.22");
      expect(hostBExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();
      expect(localExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();
    });

    it("DomainReconcilerService groups sites by host, isolates offline Host B from healthy Host A, and probes panel_certificate on local-uds", async () => {
      const dns: DnsLookup = {
        lookup: async (hostname) => {
          if (hostname.includes("site-a")) return { a: ["198.51.100.11"], aaaa: [] };
          if (hostname.includes("site-b")) return { a: ["198.51.100.22"], aaaa: [] };
          return { a: ["198.51.100.1"], aaaa: [] };
        },
      };
      const outbox = { triggerAsync: vi.fn() } as unknown as OutboxWorkerService;
      const reconciler = new DomainReconcilerService(dbClient, localExecutor, dns, config, outbox, undefined, nodeRouter);

      const expiresAt = new Date(Date.now() + 60 * 86_400_000).toISOString();
      localExecutor.certReportOverride = {
        readable: true,
        acmeEnabled: true,
        trusted: true,
        certificates: [{ hostname: "panel.multinode.test", serialNumber: "01", notAfter: expiresAt }],
        failures: [],
      };
      hostAExecutor.certReportOverride = {
        readable: true,
        acmeEnabled: true,
        trusted: true,
        certificates: [{ hostname: "site-a.example.test", serialNumber: "02", notAfter: expiresAt }],
        failures: [],
      };
      // Host B is offline during full pass
      hostBExecutor.online = false;

      await reconciler.reconcileOnce(new Date());

      // panel_certificate recorded against local-uds host
      const [panelHb] = await db
        .select()
        .from(hostAgentHeartbeats)
        .where(eq(hostAgentHeartbeats.component, "panel_certificate"));
      expect(panelHb?.hostId).toBe(hostLocalId);
      expect(panelHb?.status).toBe("online");

      // Host A's domain transitioned to active using Host A's report and enqueued site.domains with targetHostId=hostAId
      const [domA] = await db.select().from(domains).where(eq(domains.id, domainAId));
      expect(domA?.certStatus).toBe("active");

      const domainOps = await db.select().from(operations).where(eq(operations.kind, "site.domains"));
      const opForA = domainOps.find((o) => o.resourceId === siteAId);
      expect(opForA?.targetHostId).toBe(hostAId);

      // Host B was skipped cleanly: no getCertificateStatus call on Host B and no failure thrown
      expect(hostBExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();

      // Single-site reconcile for Host A does NOT touch local executor
      localExecutor.getCertificateStatusSpy.mockClear();
      hostAExecutor.getCertificateStatusSpy.mockClear();
      await reconciler.reconcileSite(siteAId, new Date());
      expect(hostAExecutor.getCertificateStatusSpy).toHaveBeenCalledTimes(1);
      expect(localExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. TLS: TlsPublishService, SiteTlsApplier, enqueueSiteTlsOperation
  // ---------------------------------------------------------------------------
  describe("TLS routing (TlsPublishService, SiteTlsApplier & tls-assignment)", () => {
    async function seedCertVersion(hostname: string, siteId: string) {
      const leaf = issueCert({ dns: [hostname], issuer: PKI.intermediate });
      const fingerprintSha256 = createHash("sha256").update(leaf.der).digest("hex");
      const created = await insertTlsCertificateWithVersion(db, {
        organizationId: orgId,
        name: `Cert for ${hostname}`,
        createdForSiteId: siteId,
        createdByUserId: adminUserId,
        masterKey: MASTER_KEY,
        version: {
          leafPem: leaf.pem,
          chainPem: PKI.intermediate.pem,
          privateKeyPem: leaf.keyPem,
          subject: leaf.x509.subject,
          issuer: leaf.x509.issuer,
          serialNumber: leaf.x509.serialNumber,
          fingerprintSha256,
          notBefore: new Date(leaf.x509.validFrom),
          notAfter: new Date(leaf.x509.validTo),
          sanDns: [hostname],
          keyType: "ec",
          keyBits: 256,
        },
      });
      return {
        versionId: created.versionId,
        fingerprintSha256,
      };
    }

    it("TlsPublishService.putMissingOnHost and publishSetOnHost route to remote host and throw NODE_TUNNEL_OFFLINE when offline", async () => {
      const publisher = new TlsPublishService(dbClient, localExecutor, config, undefined, nodeRouter);
      const { versionId, fingerprintSha256 } = await seedCertVersion("site-a.example.test", siteAId);
      const set = await publisher.buildSet(new Map([[domainAId, versionId]]));

      await publisher.putMissingOnHost(hostAId, set);
      const published = await publisher.publishSetOnHost(hostAId, set, {
        expect: [{ hostname: "site-a.example.test", fingerprintSha256 }],
      });
      expect(published.outcome).toBe("served");
      expect(hostAExecutor.manualTlsSpy).toHaveBeenCalled();
      expect(localExecutor.manualTlsSpy).not.toHaveBeenCalled();

      // Offline Host B -> NODE_TUNNEL_OFFLINE
      hostBExecutor.online = false;
      await expect(publisher.putMissingOnHost(hostBId, set)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      await expect(publisher.publishSetOnHost(hostBId, set, { expect: [] })).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
    });

    it("enqueueSiteTlsOperation sets targetHostId, SiteTlsApplier publishes to Edge fleet (skipping worker-only manualTls & applySiteRoutes), calls EdgeRouteReconciler, and preserves NODE_TUNNEL_OFFLINE on Host B", async () => {
      const reconcileSiteSpy = vi.fn(async (_targetSiteId: string) => null);
      const mockEdgeReconciler = {
        reconcileSite: reconcileSiteSpy,
      } as unknown as import("../src/edge/edge-route-reconciler.service.js").EdgeRouteReconcilerService;
      const publisher = new TlsPublishService(dbClient, localExecutor, config, undefined, nodeRouter);
      const applier = new SiteTlsApplier(
        dbClient,
        localExecutor,
        config,
        publisher,
        nodeRouter,
        mockEdgeReconciler,
      );
      const { versionId: verA } = await seedCertVersion("site-a.example.test", siteAId);

      // Configure Host A and Host B as worker-only nodes while Host Local stays the Edge node.
      await db.update(hosts).set({ nodeRoles: ["worker"] }).where(eq(hosts.id, hostAId));
      await db.update(hosts).set({ nodeRoles: ["worker"] }).where(eq(hosts.id, hostBId));
      try {
        const enqueuedA = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteAId,
            changes: [{ domainId: domainAId, versionId: verA }],
          }),
        );
        expect(enqueuedA.operation.targetHostId).toBe(hostAId);
        await transitionOperation(db, enqueuedA.operation.id, "processing");

        await applier.apply(enqueuedA.operation, {
          changes: [{ domainId: domainAId, versionId: verA }],
        });

        expect(hostAExecutor.getCertificateStatusSpy).toHaveBeenCalledTimes(1);
        expect(hostAExecutor.manualTlsSpy).not.toHaveBeenCalled();
        expect(hostAExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();
        expect(hostBExecutor.manualTlsSpy).not.toHaveBeenCalled();
        expect(localExecutor.manualTlsSpy).toHaveBeenCalled();
        expect(reconcileSiteSpy).toHaveBeenCalledWith(siteAId);
        expect(localExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();
        expect(localExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();

        // Offline Host B -> NODE_TUNNEL_OFFLINE (not generic CERTIFICATE_APPLY_FAILED)
        const { versionId: verB } = await seedCertVersion("site-b.example.test", siteBId);
        const enqueuedB = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteBId,
            changes: [{ domainId: domainBId, versionId: verB }],
          }),
        );
        expect(enqueuedB.operation.targetHostId).toBe(hostBId);
        await transitionOperation(db, enqueuedB.operation.id, "processing");

        hostBExecutor.online = false;
        await expect(
          applier.apply(enqueuedB.operation, {
            changes: [{ domainId: domainBId, versionId: verB }],
          }),
        ).rejects.toMatchObject({
          code: "NODE_TUNNEL_OFFLINE",
          retryable: true,
        });
        const [opB] = await db.select().from(operations).where(eq(operations.id, enqueuedB.operation.id));
        expect(opB?.status).toBe("failed");
        expect(opB?.errorCode).toBe("NODE_TUNNEL_OFFLINE");
      } finally {
        await db
          .update(hosts)
          .set({ nodeRoles: ["control-plane", "edge", "worker", "data"] })
          .where(eq(hosts.id, hostAId));
        await db
          .update(hosts)
          .set({ nodeRoles: ["control-plane", "edge", "worker", "data"] })
          .where(eq(hosts.id, hostBId));
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Site Files & Site Databases
  // ---------------------------------------------------------------------------
  describe("SiteFilesService, SiteFilesApplier & SiteDatabasesService routing", () => {
    it("SiteFilesService routes sync calls to Host A, sets targetHostId on enqueueArchive, and throws NODE_TUNNEL_OFFLINE before NOT_SUPPORTED when Host B is offline", async () => {
      const filesService = new SiteFilesService(dbClient, localExecutor, config, nodeRouter);
      const siteARef = { id: siteAId, organizationId: orgId, status: "ready" };
      const siteBRef = { id: siteBId, organizationId: orgId, status: "ready" };
      const actor = makeFilesActor();

      await filesService.mkdir(siteARef, actor, { path: "remote-dir" });
      const listed = await filesService.list(siteARef, actor, { path: "" });
      expect(listed.entries.some((e) => e.name === "remote-dir")).toBe(true);
      expect(hostAExecutor.siteFilesSpy).toHaveBeenCalled();
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();

      const accepted = await filesService.enqueueArchive(siteARef, actor, {
        body: { paths: ["remote-dir"], to: "backup.zip" },
        idempotencyKey: `idem_archive_${randomUUID()}`,
      });
      const [opA] = await db.select().from(operations).where(eq(operations.id, accepted.operationId));
      expect(opA?.targetHostId).toBe(hostAId);

      // Offline Host B throws NODE_TUNNEL_OFFLINE (NOT NOT_SUPPORTED!)
      hostBExecutor.online = false;
      await expect(filesService.list(siteBRef, actor, { path: "" })).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      await expect(
        filesService.enqueueArchive(siteBRef, actor, {
          body: { paths: ["index.php"], to: "out.zip" },
          idempotencyKey: `idem_archive_offline_${randomUUID()}`,
        }),
      ).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();
    });

    it("SiteFilesApplier executes archive on Host A (never local) and fails with NODE_TUNNEL_OFFLINE when Host B is offline", async () => {
      const filesApplier = new SiteFilesApplier(dbClient, localExecutor, config, nodeRouter);

      await hostAExecutor.sim.siteFiles({
        serviceInstanceId: svcAId,
        siteType: "wordpress",
        op: "mkdir",
        path: "packme",
      });
      const enqueuedA = await enqueueOperationTransactional(db, {
        organizationId: orgId,
        kind: "site.files.archive",
        resourceType: "site",
        resourceId: siteAId,
        targetHostId: hostAId,
        lockKey: `site:${siteAId}`,
        steps: [...SITE_FILES_ARCHIVE_STEPS],
        outboxPayload: { op: "archive", paths: ["packme"], to: "packme.zip" },
      });
      await transitionOperation(db, enqueuedA.operation.id, "processing");

      await filesApplier.apply(enqueuedA.operation, { paths: ["packme"], to: "packme.zip" });
      expect(hostAExecutor.siteFilesSpy).toHaveBeenCalledWith(
        expect.objectContaining({ serviceInstanceId: svcAId, op: "archive" }),
      );
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();

      // Offline Host B
      hostBExecutor.online = false;
      const enqueuedB = await enqueueOperationTransactional(db, {
        organizationId: orgId,
        kind: "site.files.archive",
        resourceType: "site",
        resourceId: siteBId,
        targetHostId: hostBId,
        lockKey: `site:${siteBId}`,
        steps: [...SITE_FILES_ARCHIVE_STEPS],
        outboxPayload: { op: "archive", paths: ["index.php"], to: "b.zip" },
      });
      await transitionOperation(db, enqueuedB.operation.id, "processing");
      await expect(
        filesApplier.apply(enqueuedB.operation, { paths: ["index.php"], to: "b.zip" }),
      ).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      const [opB] = await db.select().from(operations).where(eq(operations.id, enqueuedB.operation.id));
      expect(opB?.errorCode).toBe("NODE_TUNNEL_OFFLINE");
    });

    it("SiteDatabasesService routes to Host A, throws NODE_TUNNEL_OFFLINE when offline, and never downgrades mid-call NODE_TUNNEL_OFFLINE", async () => {
      const dbService = new SiteDatabasesService(dbClient, localExecutor, config, authz, nodeRouter);
      const siteARef = { id: siteAId, organizationId: orgId, status: "ready" };
      const siteBRef = { id: siteBId, organizationId: orgId, status: "ready" };
      const actor = makeActor();

      const created = await dbService.createDatabase(siteARef, actor, "shop");
      expect(created.database.name.endsWith("_shop")).toBe(true);
      const listed = await dbService.list(siteARef);
      expect(listed.databases.some((d) => d.name === created.database.name)).toBe(true);
      expect(hostAExecutor.siteDatabasesSpy).toHaveBeenCalled();
      expect(localExecutor.siteDatabasesSpy).not.toHaveBeenCalled();

      // Offline Host B before call
      hostBExecutor.online = false;
      await expect(dbService.list(siteBRef)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });

      // Mid-call non-ambiguous NODE_TUNNEL_OFFLINE is preserved (not downgraded to DOCKER_ENGINE_UNAVAILABLE)
      hostAExecutor.siteDatabasesSpy.mockRejectedValueOnce(
        new ExecutorIpcClientError("tunnel disconnected", "NODE_TUNNEL_OFFLINE", 503, false),
      );
      await expect(dbService.list(siteARef)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });

      // Direct mapper check
      const mapped = mapSiteDatabaseExecutorError(
        new ExecutorIpcClientError("tunnel lost", "NODE_TUNNEL_OFFLINE", 503, false),
      );
      expect(mapped).toBeInstanceOf(ControlPlaneError);
      expect(mapped.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(mapped.retryable).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. WordPress & WordPress Import
  // ---------------------------------------------------------------------------
  describe("WordPress & WordPress Import routing", () => {
    it("SiteWordpressService assertUsable, refresh targetHostId, and resetPassword route to Host A and preserve NODE_TUNNEL_OFFLINE", async () => {
      const wpService = new SiteWordpressService(dbClient, localExecutor, config, nodeRouter);
      const siteADto = makeManagedSiteDto(siteAId, "site-a");
      const siteBDto = makeManagedSiteDto(siteBId, "site-b");
      const actor = makeActor();

      await expect(wpService.assertUsable(siteADto)).resolves.toBeUndefined();

      const accepted = await wpService.refresh(siteADto, actor, `idem_wp_ref_${randomUUID()}`);
      const [opA] = await db.select().from(operations).where(eq(operations.id, accepted.operationId));
      expect(opA?.targetHostId).toBe(hostAId);
      // Clear active operation so resetPassword is not blocked by site lock
      await db.delete(operations).where(eq(operations.id, accepted.operationId));

      await saveSiteWordpressState(db, {
        organizationId: orgId,
        siteId: siteAId,
        state: {
          coreVersion: "6.8.1",
          coreUpdate: null,
          updatesKnown: true,
          plugins: [],
          themes: [],
          administrators: [{ id: 1, login: "admin" }],
          checkedAt: new Date().toISOString(),
          problem: null,
        },
      });

      const reset = await wpService.resetPassword(siteADto, actor, "1");
      expect(reset.temporaryPassword.length).toBeGreaterThanOrEqual(16);
      expect(hostAExecutor.runSiteJobSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "wordpress.reset-password", siteId: siteAId }),
      );
      expect(localExecutor.runSiteJobSpy).not.toHaveBeenCalled();

      // Mid-call non-ambiguous NODE_TUNNEL_OFFLINE does NOT write outcome: "unknown" audit or downgrade to DOCKER_ENGINE_UNAVAILABLE
      const auditCountBeforeOffline = (await db.select().from(auditEvents)).length;
      hostAExecutor.runSiteJobSpy.mockRejectedValueOnce(
        new ExecutorIpcClientError("tunnel offline", "NODE_TUNNEL_OFFLINE", 503, false),
      );
      await expect(wpService.resetPassword(siteADto, actor, "1")).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      const auditsAfterOffline = await db.select().from(auditEvents);
      expect(auditsAfterOffline).toHaveLength(auditCountBeforeOffline);

      // Offline Host B fails assertUsable with NODE_TUNNEL_OFFLINE
      hostBExecutor.online = false;
      await expect(wpService.assertUsable(siteBDto)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
    });

    it("SiteWordpressApplier routes inspect and update jobs to Host A and fails with NODE_TUNNEL_OFFLINE on offline Host B", async () => {
      const backupsApplier = new SiteBackupsApplier(dbClient, localExecutor, config);
      const wpApplier = new SiteWordpressApplier(backupsApplier, dbClient, localExecutor, config, nodeRouter);

      const enqueuedInspect = await enqueueOperationTransactional(db, {
        organizationId: orgId,
        kind: "site.wordpress.inspect",
        resourceType: "site",
        resourceId: siteAId,
        targetHostId: hostAId,
        lockKey: `site:${siteAId}`,
        steps: [...SITE_WORDPRESS_INSPECT_STEPS],
        outboxPayload: { siteId: siteAId },
      });
      await transitionOperation(db, enqueuedInspect.operation.id, "processing");

      await wpApplier.apply(enqueuedInspect.operation);
      expect(hostAExecutor.runSiteJobSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "wordpress.inspect", siteId: siteAId }),
      );
      expect(localExecutor.runSiteJobSpy).not.toHaveBeenCalled();

      hostBExecutor.online = false;
      const enqueuedUpdateB = await enqueueOperationTransactional(db, {
        organizationId: orgId,
        kind: "site.wordpress.update",
        resourceType: "site",
        resourceId: siteBId,
        targetHostId: hostBId,
        lockKey: `site:${siteBId}`,
        steps: [...SITE_WORDPRESS_UPDATE_STEPS],
        outboxPayload: { siteId: siteBId, target: { scope: "core" } },
      });
      await transitionOperation(db, enqueuedUpdateB.operation.id, "processing");
      await expect(wpApplier.apply(enqueuedUpdateB.operation)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
      });
      expect(localExecutor.runSiteJobSpy).not.toHaveBeenCalled();
    });

    it("SiteWordpressImportService & SiteWordpressImportApplier route to Host A, check per-host availability, and propagate NODE_TUNNEL_OFFLINE", async () => {
      const wpService = new SiteWordpressService(dbClient, localExecutor, config, nodeRouter);
      const importService = new SiteWordpressImportService(dbClient, localExecutor, config, wpService, nodeRouter);
      const backupsApplier = new SiteBackupsApplier(dbClient, localExecutor, config);
      const wpApplier = new SiteWordpressApplier(backupsApplier, dbClient, localExecutor, config, nodeRouter);
      const importApplier = new SiteWordpressImportApplier(
        backupsApplier,
        wpApplier,
        dbClient,
        localExecutor,
        config,
        nodeRouter,
      );

      const siteADto = makeManagedSiteDto(siteAId, "site-a");
      const siteBDto = makeManagedSiteDto(siteBId, "site-b");
      const actor = makeActor();

      // Upload archive and dump to Host A
      const viewA = await importService.get(siteADto);
      expect(viewA.available).toBe(true);
      expect(hostAExecutor.siteFilesSpy).toHaveBeenCalledWith(expect.objectContaining({ op: "import.stat" }));
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();

      await importService.putChunk(
        siteADto,
        "archive",
        { uploadId: "upl_remote_a_archive_001", offset: 0, dataBase64: b64(WP_ZIP), final: true },
        actor,
      );
      await importService.putChunk(
        siteADto,
        "dump",
        { uploadId: "upl_remote_a_dump_0001", offset: 0, dataBase64: b64(WP_DUMP), final: true },
        actor,
      );
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();

      const started = await importService.start(siteADto, `idem_wp_imp_${randomUUID()}`, actor);
      const [importOpA] = await db.select().from(operations).where(eq(operations.id, started.operationId));
      expect(importOpA?.targetHostId).toBe(hostAId);
      await transitionOperation(db, importOpA!.id, "processing");

      // Run applier -> executes files & jobs on Host A ONLY
      await importApplier.apply(importOpA!);
      expect(hostAExecutor.siteFilesSpy).toHaveBeenCalledWith(expect.objectContaining({ op: "import.unpack" }));
      expect(hostAExecutor.runSiteJobSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "wordpress.import-finalize", siteId: siteAId }),
      );
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();
      expect(localExecutor.runSiteJobSpy).not.toHaveBeenCalled();

      // Offline Host B -> get(), putChunk & applier ALL fail with retryable NODE_TUNNEL_OFFLINE
      hostBExecutor.online = false;
      await expect(importService.get(siteBDto)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      await expect(
        importService.putChunk(
          siteBDto,
          "archive",
          { uploadId: "upl_remote_b_archive_001", offset: 0, dataBase64: b64(WP_ZIP), final: true },
          actor,
        ),
      ).rejects.toMatchObject({ code: "NODE_TUNNEL_OFFLINE", retryable: true });

      const enqueuedImportB = await enqueueOperationTransactional(db, {
        organizationId: orgId,
        kind: WORDPRESS_IMPORT_KIND,
        resourceType: "site",
        resourceId: siteBId,
        targetHostId: hostBId,
        lockKey: `site:${siteBId}`,
        steps: [...SITE_WORDPRESS_IMPORT_STEPS],
        outboxPayload: { siteId: siteBId },
      });
      await transitionOperation(db, enqueuedImportB.operation.id, "processing");
      await expect(importApplier.apply(enqueuedImportB.operation)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      expect(localExecutor.siteFilesSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Site SFTP per-host grouping & offline rollback isolation
  // ---------------------------------------------------------------------------
  describe("SiteSftpService per-host grouping & offline isolation", () => {
    const noopAudit: SftpAuditFn = async () => undefined;

    it("routes get() and mutations per host, isolates users per host, preserves NODE_TUNNEL_OFFLINE after DB rollback, and heals dirty hosts independently", async () => {
      const sftpService = new SiteSftpService(dbClient, localExecutor, config, undefined, nodeRouter);
      const siteARef = { id: siteAId, organizationId: orgId, status: "ready" };
      const siteBRef = { id: siteBId, organizationId: orgId, status: "ready" };

      // get() reads remote host's SFTP status and IPv4
      const infoA = await sftpService.get(siteARef);
      expect(infoA.host).toBe("198.51.100.11");
      expect(infoA.port).toBe(2221);
      expect(infoA.hostKeyFingerprint).toBe(hostAExecutor.sftpFingerprint);
      expect(localExecutor.getSftpStatusSpy).not.toHaveBeenCalled();

      // Create user on Site A -> sent ONLY to Host A with ONLY Host A users
      const userA = await sftpService.createUser(siteARef, "alice", noopAudit);
      expect(hostAExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.siteId)).toEqual([siteAId]);
      expect(localExecutor.applySftpAccessSpy).not.toHaveBeenCalled();
      expect(hostBExecutor.applySftpAccessSpy).not.toHaveBeenCalled();

      // Create user on Site B -> sent ONLY to Host B with ONLY Host B users (never includes Host A's alice!)
      const userB = await sftpService.createUser(siteBRef, "bob", noopAudit);
      expect(hostBExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(hostBExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.siteId)).toEqual([siteBId]);
      expect(hostBExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.username)).toEqual([
        userB.user.username,
      ]);
      expect(hostAExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(localExecutor.applySftpAccessSpy).not.toHaveBeenCalled();

      // Take Host B offline -> createUser on Site B rolls back DB row AND throws NODE_TUNNEL_OFFLINE (not DOCKER_ENGINE_UNAVAILABLE)
      hostBExecutor.online = false;
      const offlineInfoB = await sftpService.get(siteBRef);
      expect(offlineInfoB.host).toBe("198.51.100.22");
      expect(offlineInfoB.port).toBeNull();
      expect(offlineInfoB.hostKeyFingerprint).toBeNull();

      await expect(sftpService.createUser(siteBRef, "charlie", noopAudit)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      // DB rollback verified: only bob remains on Site B
      const remainingB = await listSiteSftpUsers(db, { organizationId: orgId, siteId: siteBId });
      expect(remainingB.map((u) => u.username)).toEqual([userB.user.username]);

      // Reset password on offline Host B also preserves NODE_TUNNEL_OFFLINE
      await expect(sftpService.resetPassword(siteBRef, userB.user.id, noopAudit)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });

      // Delete user and removeSite on offline Host B also preserve NODE_TUNNEL_OFFLINE after DB rollback
      await expect(sftpService.deleteUser(siteBRef, userB.user.id, noopAudit)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      const stillPresentB = await listSiteSftpUsers(db, { organizationId: orgId, siteId: siteBId });
      expect(stillPresentB.map((u) => u.username)).toEqual([userB.user.username]);

      await expect(sftpService.removeSite(orgId, siteBId)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      const stillPresentAfterRemoveB = await listSiteSftpUsers(db, { organizationId: orgId, siteId: siteBId });
      expect(stillPresentAfterRemoveB.map((u) => u.username)).toEqual([userB.user.username]);

      // Host A mutations STILL work cleanly while Host B is offline & dirty!
      hostAExecutor.applySftpAccessSpy.mockClear();
      const userA2 = await sftpService.createUser(siteARef, "dave", noopAudit);
      expect(hostAExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.username).sort()).toEqual(
        [userA.user.username, userA2.user.username].sort(),
      );

      // ensureApplied() while Host B is offline updates healthy hosts without blocking and throws NODE_TUNNEL_OFFLINE for Host B
      hostAExecutor.applySftpAccessSpy.mockClear();
      hostBExecutor.applySftpAccessSpy.mockClear();
      await expect(sftpService.ensureApplied(true)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
      });
      // Healthy Host A STILL received its forced sync!
      expect(hostAExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.every((u) => u.siteId === siteAId)).toBe(true);

      // Bring Host B back online -> ensureApplied(false) heals dirty Host B ONLY (Host A already clean!)
      hostBExecutor.online = true;
      hostAExecutor.applySftpAccessSpy.mockClear();
      hostBExecutor.applySftpAccessSpy.mockClear();
      await sftpService.ensureApplied(false);
      expect(hostBExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(hostBExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.username)).toEqual([
        userB.user.username,
      ]);
      expect(hostAExecutor.applySftpAccessSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Admin Terminal: persisted hostId, remote RPCs, NODE_TUNNEL_OFFLINE & sweep isolation
  // ---------------------------------------------------------------------------
  describe("AdminTerminalService multi-node routing & sweep isolation", () => {
    it("persists hostId on open, routes write/read/close to Host A (never local), preserves NODE_TUNNEL_OFFLINE, and isolates offline Host B during sweepOnce", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const terminalService = new AdminTerminalService(
        dbClient,
        localExecutor,
        config,
        authz,
        undefined,
        nodeRouter,
      );
      const auth = makeAuthContext();

      // Open session on Site A -> persisted hostId === hostAId, routed ONLY to Host A
      const openedA = await terminalService.open(auth, createMockRequest(), siteAId, { code: nextTotpCode() });
      const storedA = await findTerminalSession(db, openedA.sessionId, adminUserId);
      expect(storedA?.hostId).toBe(hostAId);
      expect(hostAExecutor.openTerminalSpy).toHaveBeenCalledTimes(1);
      expect(localExecutor.openTerminalSpy).not.toHaveBeenCalled();

      // write, read, close route ONLY to Host A
      await terminalService.write(auth, openedA.sessionId, { input: "echo hi\n" });
      const readA = await terminalService.read(auth, openedA.sessionId, { cursor: 0 });
      expect(typeof readA.cursor).toBe("number");
      await terminalService.close(auth, createMockRequest(), openedA.sessionId);

      expect(hostAExecutor.writeTerminalSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.readTerminalSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.closeTerminalSpy).toHaveBeenCalledTimes(1);
      expect(localExecutor.writeTerminalSpy).not.toHaveBeenCalled();
      expect(localExecutor.readTerminalSpy).not.toHaveBeenCalled();
      expect(localExecutor.closeTerminalSpy).not.toHaveBeenCalled();

      // Open session on Host B while online, then take Host B offline
      const openedB = await terminalService.open(auth, createMockRequest(), siteBId, { code: nextTotpCode() });
      const storedB = await findTerminalSession(db, openedB.sessionId, adminUserId);
      expect(storedB?.hostId).toBe(hostBId);

      hostBExecutor.online = false;
      // write, read, close on offline Host B throw NODE_TUNNEL_OFFLINE (NEVER DOCKER_ENGINE_UNAVAILABLE)
      await expect(terminalService.write(auth, openedB.sessionId, { input: "ls\n" })).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      await expect(terminalService.read(auth, openedB.sessionId, { cursor: 0 })).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      await expect(terminalService.close(auth, createMockRequest(), openedB.sessionId)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });
      // open on offline Host B throws NODE_TUNNEL_OFFLINE before spending TOTP or opening a DB row
      await expect(
        terminalService.open(auth, createMockRequest(), siteBId, { code: "000000" }),
      ).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
        retryable: true,
      });

      // Seed a stale open DB session on online Host A (missing from Host A executor) + an orphan shell on Host A
      const staleSessionAId = `term_${randomUUID().replace(/-/g, "")}`;
      const openedAtPast = new Date(Date.now() - TERMINAL_OPEN_GRACE_MS * 10);
      await openTerminalSession(db, {
        id: staleSessionAId,
        userId: adminUserId,
        siteId: siteAId,
        organizationId: orgId,
        containerName: `hp_svc_${svcAId}`,
        hostId: hostAId,
        ipAddress: "127.0.0.1",
        userAgent: "vitest",
        requestId: "req_stale_a",
      });
      await db
        .update(adminTerminalSessions)
        .set({ openedAt: openedAtPast })
        .where(eq(adminTerminalSessions.id, staleSessionAId));
      // Also push Host B's open session way past grace period
      await db
        .update(adminTerminalSessions)
        .set({ openedAt: openedAtPast })
        .where(eq(adminTerminalSessions.id, openedB.sessionId));

      // Create an orphan shell on Host A executor with no DB row
      const orphanSessionAId = `term_${randomUUID().replace(/-/g, "")}`;
      await hostAExecutor.sim.openTerminal({
        sessionId: orphanSessionAId,
        siteId: siteAId,
        serviceInstanceId: svcAId,
        siteType: "wordpress",
        promptName: "site-a",
      });
      // And open a valid local session on local-uds host to verify local bucket does not break
      const openedLocal = await terminalService.open(auth, createMockRequest(), siteLocalId, { code: nextTotpCode() });
      const storedLocal = await findTerminalSession(db, openedLocal.sessionId, adminUserId);
      expect(storedLocal?.hostId).toBe(hostLocalId);

      hostAExecutor.closeTerminalSpy.mockClear();
      localExecutor.closeTerminalSpy.mockClear();

      // Run sweep while Host B is offline!
      await terminalService.sweepOnce(new Date(Date.now() + TERMINAL_OPEN_GRACE_MS * 2));

      // 1. Offline Host B's open session is STILL OPEN (NEVER marked executor_gone!)
      const bAfterSweep = await findTerminalSession(db, openedB.sessionId, adminUserId);
      expect(bAfterSweep?.closedAt).toBeNull();
      expect(bAfterSweep?.closeReason).toBeNull();

      // 2. Online Host A's stale DB session WAS closed as executor_gone
      const staleAAfterSweep = await findTerminalSession(db, staleSessionAId, adminUserId);
      expect(staleAAfterSweep?.closedAt).not.toBeNull();
      expect(staleAAfterSweep?.closeReason).toBe("executor_gone");

      // 3. Online Host A's orphan shell WAS closed on Host A's executor (NOT local!)
      expect(hostAExecutor.closeTerminalSpy).toHaveBeenCalledWith({ sessionId: orphanSessionAId });
      expect(localExecutor.closeTerminalSpy).not.toHaveBeenCalledWith({ sessionId: orphanSessionAId });

      // 4. Local-uds session remained open and unaffected!
      const localAfterSweep = await findTerminalSession(db, openedLocal.sessionId, adminUserId);
      expect(localAfterSweep?.closedAt).toBeNull();

      // 5. Even when Host B reports online=true but listTerminals() throws mid-sweep, Host B's session is still NOT marked executor_gone
      hostBExecutor.online = true;
      hostBExecutor.listTerminalsSpy.mockRejectedValueOnce(
        new ExecutorIpcClientError("tunnel dropped", "NODE_TUNNEL_OFFLINE", 503, false),
      );
      await terminalService.sweepOnce(new Date(Date.now() + TERMINAL_OPEN_GRACE_MS * 4));
      const bAfterListThrow = await findTerminalSession(db, openedB.sessionId, adminUserId);
      expect(bAfterListThrow?.closedAt).toBeNull();
      expect(bAfterListThrow?.closeReason).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Review Fix Wave B — TLS blast-radius isolation, SFTP scoping/dedup,
  //    NAT publicIpv4, remote phpMyAdmin guard & mid-call NODE_TUNNEL_OFFLINE fidelity
  // ---------------------------------------------------------------------------
  describe("Review Fix Wave B — Isolation, NAT IPv4, phpMyAdmin guard & mid-call NODE_TUNNEL_OFFLINE", () => {
    async function seedCertVersionForWaveB(hostname: string, siteId: string) {
      const leaf = issueCert({ dns: [hostname], issuer: PKI.intermediate });
      const fingerprintSha256 = createHash("sha256").update(leaf.der).digest("hex");
      const created = await insertTlsCertificateWithVersion(db, {
        organizationId: orgId,
        name: `WaveB Cert for ${hostname}`,
        createdForSiteId: siteId,
        createdByUserId: adminUserId,
        masterKey: MASTER_KEY,
        version: {
          leafPem: leaf.pem,
          chainPem: PKI.intermediate.pem,
          privateKeyPem: leaf.keyPem,
          subject: leaf.x509.subject,
          issuer: leaf.x509.issuer,
          serialNumber: leaf.x509.serialNumber,
          fingerprintSha256,
          notBefore: new Date(leaf.x509.validFrom),
          notAfter: new Date(leaf.x509.validTo),
          sanDns: [hostname],
          keyType: "ec",
          keyBits: 256,
        },
      });
      return {
        versionId: created.versionId,
        fingerprintSha256,
      };
    }

    it("TLS Edge-fleet convergence: worker-only Host A never receives manualTls/applySiteRoutes, converge() keeps full Edge TLS set without evicting remote certs, isolates offline Edge Host B, and rolls back Edge nodes on failure", async () => {
      const reconcileSiteSpy = vi.fn(async (_targetSiteId: string) => null);
      const mockEdgeReconciler = {
        reconcileSite: reconcileSiteSpy,
      } as unknown as import("../src/edge/edge-route-reconciler.service.js").EdgeRouteReconcilerService;
      const publisher = new TlsPublishService(dbClient, localExecutor, config, undefined, nodeRouter);
      const applier = new SiteTlsApplier(
        dbClient,
        localExecutor,
        config,
        publisher,
        nodeRouter,
        mockEdgeReconciler,
      );

      // Host A is worker-only (no Traefik); Host Local and Host B are eligible Edge nodes.
      await db.update(hosts).set({ nodeRoles: ["worker"] }).where(eq(hosts.id, hostAId));
      await db.delete(edgeTlsPublishState);
      try {
        const localCert = await seedCertVersionForWaveB("local-site.example.test", siteLocalId);
        const bCert = await seedCertVersionForWaveB("site-b.example.test", siteBId);
        const aCert = await seedCertVersionForWaveB("site-a.example.test", siteAId);

        // Apply local cert to local-site
        const enqLocal = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteLocalId,
            changes: [{ domainId: domainLocalId, versionId: localCert.versionId }],
          }),
        );
        await transitionOperation(db, enqLocal.operation.id, "processing");
        await applier.apply(enqLocal.operation, {
          changes: [{ domainId: domainLocalId, versionId: localCert.versionId }],
        });

        // Apply Host B cert to site-b
        const enqB = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteBId,
            changes: [{ domainId: domainBId, versionId: bCert.versionId }],
          }),
        );
        await transitionOperation(db, enqB.operation.id, "processing");
        await applier.apply(enqB.operation, {
          changes: [{ domainId: domainBId, versionId: bCert.versionId }],
        });

        // Reset spies and apply Host A (worker-only) cert to site-a:
        // Worker A MUST receive ZERO manualTls/applySiteRoutes calls; Edge nodes receive full Edge TLS set.
        localExecutor.manualTlsSpy.mockClear();
        hostAExecutor.manualTlsSpy.mockClear();
        hostAExecutor.applySiteRoutesSpy.mockClear();
        hostBExecutor.manualTlsSpy.mockClear();
        reconcileSiteSpy.mockClear();

        const enqA = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteAId,
            changes: [{ domainId: domainAId, versionId: aCert.versionId }],
          }),
        );
        await transitionOperation(db, enqA.operation.id, "processing");
        await applier.apply(enqA.operation, {
          changes: [{ domainId: domainAId, versionId: aCert.versionId }],
        });

        expect(hostAExecutor.manualTlsSpy).not.toHaveBeenCalled();
        expect(hostAExecutor.applySiteRoutesSpy).not.toHaveBeenCalled();
        expect(reconcileSiteSpy).toHaveBeenCalledWith(siteAId);

        const expectedFullEntries = [
          { versionId: localCert.versionId, assignedHosts: ["local-site.example.test"] },
          { versionId: bCert.versionId, assignedHosts: ["site-b.example.test"] },
          { versionId: aCert.versionId, assignedHosts: ["site-a.example.test"] },
        ].sort((x, y) => x.versionId.localeCompare(y.versionId));

        for (const edgeExec of [localExecutor, hostBExecutor]) {
          const pubs = edgeExec.manualTlsSpy.mock.calls
            .map(([req]) => req)
            .filter((req): req is Extract<ManualTlsRequest, { action: "publish" }> => req.action === "publish");
          expect(pubs).toHaveLength(1);
          expect(pubs[0]!.entries).toEqual(expectedFullEntries);
        }

        // Verify TlsPublishService.converge() with a dirty generation:
        // Local Edge converges with FULL Edge TLS set (never evicting remote-worker certs!),
        // worker-only Host A is skipped, offline Edge Host B is isolated and recorded in edge_tls_publish_state.
        await bumpTlsDesiredGeneration(db);
        const [beforeState] = await db.select().from(tlsPublishState);
        expect(beforeState!.desiredGeneration).toBeGreaterThan(beforeState!.confirmedGeneration);

        localExecutor.manualTlsSpy.mockClear();
        hostAExecutor.manualTlsSpy.mockClear();
        hostBExecutor.manualTlsSpy.mockClear();

        hostBExecutor.online = false;
        const partialRes = await publisher.converge();
        expect(partialRes.status).toBe("unconverged");
        const [afterPartialState] = await db.select().from(tlsPublishState);
        expect(afterPartialState!.confirmedGeneration).toBeLessThan(afterPartialState!.desiredGeneration);

        const localPublished = localExecutor.manualTlsSpy.mock.calls
          .map(([req]) => req)
          .filter((req): req is Extract<ManualTlsRequest, { action: "publish" }> => req.action === "publish");
        expect(localPublished[0]?.entries).toEqual(expectedFullEntries);
        expect(hostAExecutor.manualTlsSpy).not.toHaveBeenCalled();
        expect(hostBExecutor.manualTlsSpy).not.toHaveBeenCalled();

        const [edgeBStateOffline] = await db
          .select()
          .from(edgeTlsPublishState)
          .where(eq(edgeTlsPublishState.hostId, hostBId));
        expect(edgeBStateOffline?.lastError).toBeTruthy();

        // Bring Edge Host B back online -> converge() converges Host B with full Edge TLS set and advances confirmedGeneration.
        hostBExecutor.online = true;
        hostBExecutor.manualTlsSpy.mockClear();
        const fullRes = await publisher.converge();
        expect(fullRes.status).toBe("converged");
        const hostBConverged = hostBExecutor.manualTlsSpy.mock.calls
          .map(([req]) => req)
          .filter((req): req is Extract<ManualTlsRequest, { action: "publish" }> => req.action === "publish");
        expect(hostBConverged[0]?.entries).toEqual(expectedFullEntries);
        const [afterFullState] = await db.select().from(tlsPublishState);
        expect(afterFullState!.confirmedGeneration).toBeGreaterThanOrEqual(afterFullState!.desiredGeneration);

        // Verify SiteTlsApplier rollback on speculative Edge refusal restores Edge 1 without touching worker-only Host A
        // and leaves edge_tls_publish_state free of stale lastError.
        const aCert2 = await seedCertVersionForWaveB("site-a.example.test", siteAId);
        const enqAFail = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteAId,
            changes: [{ domainId: domainAId, versionId: aCert2.versionId }],
          }),
        );
        await transitionOperation(db, enqAFail.operation.id, "processing");
        localExecutor.manualTlsSpy.mockClear();
        hostAExecutor.manualTlsSpy.mockClear();
        hostBExecutor.manualTlsSpy.mockClear();
        const [edgeBBeforeSpeculative] = await db
          .select()
          .from(edgeTlsPublishState)
          .where(eq(edgeTlsPublishState.hostId, hostBId));
        expect(edgeBBeforeSpeculative?.lastError).toBeNull();
        const origHostBManualTls = hostBExecutor.sim.manualTls.bind(hostBExecutor.sim);
        hostBExecutor.manualTlsSpy.mockImplementationOnce(async (req) => origHostBManualTls(req));
        hostBExecutor.manualTlsSpy.mockImplementation(async (req) => {
          if (req.action === "publish") {
            return {
              outcome: "acme_eviction_required",
              generation: 0,
              evicted: [],
              collateralHosts: [],
            };
          }
          return origHostBManualTls(req);
        });
        await db.update(domains).set({ certMode: "acme", manualCertificateVersionId: null }).where(eq(domains.id, domainAId));
        try {
          await expect(
            applier.apply(enqAFail.operation, {
              changes: [{ domainId: domainAId, versionId: aCert2.versionId }],
            }),
          ).rejects.toMatchObject({ code: "CERTIFICATE_SNI_MISMATCH" });
        } finally {
          hostBExecutor.manualTlsSpy.mockImplementation(origHostBManualTls);
        }
        expect(hostAExecutor.manualTlsSpy).not.toHaveBeenCalled();
        const expectedRollbackEntries = [
          { versionId: localCert.versionId, assignedHosts: ["local-site.example.test"] },
          { versionId: bCert.versionId, assignedHosts: ["site-b.example.test"] },
        ].sort((x, y) => x.versionId.localeCompare(y.versionId));
        const localRollbackPublishes = localExecutor.manualTlsSpy.mock.calls
          .map(([req]) => req)
          .filter((req): req is Extract<ManualTlsRequest, { action: "publish" }> => req.action === "publish");
        expect(localRollbackPublishes).toHaveLength(2);
        expect(localRollbackPublishes[1]!.entries).toEqual(expectedRollbackEntries);
        const [edgeBAfterSpeculative] = await db
          .select()
          .from(edgeTlsPublishState)
          .where(eq(edgeTlsPublishState.hostId, hostBId));
        expect(edgeBAfterSpeculative?.lastError).toBeNull();
        expect(edgeBAfterSpeculative?.confirmedGeneration).toBe(edgeBBeforeSpeculative?.confirmedGeneration);
        await db.update(domains).set({ certMode: "manual", manualCertificateVersionId: aCert.versionId }).where(eq(domains.id, domainAId));

        // Verify applying manual TLS to a LOCAL CP-hosted site in multi-node mode publishes the FULL set
        // across ALL eligible Edges (preserving remote-worker cert aCert) and reconciles routes AFTER settle commits.
        const localCert2 = await seedCertVersionForWaveB("local-site.example.test", siteLocalId);
        let domainStateDuringReconcile: { certMode: string; certStatus: string; versionId: string | null } | null = null;
        reconcileSiteSpy.mockImplementationOnce(async (targetSiteId: string) => {
          if (targetSiteId === siteLocalId) {
            const [d] = await db.select().from(domains).where(eq(domains.id, domainLocalId));
            domainStateDuringReconcile = d
              ? { certMode: d.certMode, certStatus: d.certStatus, versionId: d.manualCertificateVersionId }
              : null;
          }
          return null;
        });
        await db.update(domains).set({ certMode: "acme", manualCertificateVersionId: null }).where(eq(domains.id, domainLocalId));
        localExecutor.manualTlsSpy.mockClear();
        hostBExecutor.manualTlsSpy.mockClear();
        reconcileSiteSpy.mockClear();
        const enqLocalMulti = await db.transaction((tx) =>
          enqueueSiteTlsOperation(tx, {
            organizationId: orgId,
            siteId: siteLocalId,
            changes: [{ domainId: domainLocalId, versionId: localCert2.versionId }],
          }),
        );
        await transitionOperation(db, enqLocalMulti.operation.id, "processing");
        await applier.apply(enqLocalMulti.operation, {
          changes: [{ domainId: domainLocalId, versionId: localCert2.versionId }],
        });
        const expectedLocalMultiEntries = [
          { versionId: localCert2.versionId, assignedHosts: ["local-site.example.test"] },
          { versionId: bCert.versionId, assignedHosts: ["site-b.example.test"] },
          { versionId: aCert.versionId, assignedHosts: ["site-a.example.test"] },
        ].sort((x, y) => x.versionId.localeCompare(y.versionId));
        for (const edgeExec of [localExecutor, hostBExecutor]) {
          const pubs = edgeExec.manualTlsSpy.mock.calls
            .map(([req]) => req)
            .filter((req): req is Extract<ManualTlsRequest, { action: "publish" }> => req.action === "publish");
          expect(pubs).toHaveLength(1);
          expect(pubs[0]!.entries).toEqual(expectedLocalMultiEntries);
        }
        expect(reconcileSiteSpy).toHaveBeenCalledWith(siteLocalId);
        expect(domainStateDuringReconcile).toEqual({
          certMode: "manual",
          certStatus: "active",
          versionId: localCert2.versionId,
        });

        // Verify converge() catches up a newly added/missing Edge state row even when global desired <= confirmed,
        // and getEdgeFleetStatus() excludes nat-outbound Edge nodes.
        const [settledState] = await db.select().from(tlsPublishState);
        expect(settledState!.confirmedGeneration).toBeGreaterThanOrEqual(settledState!.desiredGeneration);
        await db.delete(edgeTlsPublishState).where(eq(edgeTlsPublishState.hostId, hostBId));
        hostBExecutor.manualTlsSpy.mockClear();
        const catchupRes = await publisher.converge();
        expect(catchupRes.status).toBe("converged");
        const [caughtUpB] = await db
          .select()
          .from(edgeTlsPublishState)
          .where(eq(edgeTlsPublishState.hostId, hostBId));
        expect(caughtUpB?.confirmedGeneration).toBe(settledState!.desiredGeneration);
        expect(caughtUpB?.lastError).toBeNull();

        // Verify converge() retries an Edge with lastError !== null even when confirmedGeneration === desiredGeneration.
        await db
          .update(edgeTlsPublishState)
          .set({ lastError: "transient rpc error" })
          .where(eq(edgeTlsPublishState.hostId, hostBId));
        hostBExecutor.manualTlsSpy.mockClear();
        const recoverErrRes = await publisher.converge();
        expect(recoverErrRes.status).toBe("converged");
        expect(hostBExecutor.manualTlsSpy).toHaveBeenCalled();
        const [edgeBRecovered] = await db
          .select()
          .from(edgeTlsPublishState)
          .where(eq(edgeTlsPublishState.hostId, hostBId));
        expect(edgeBRecovered?.lastError).toBeNull();

        await db.update(hosts).set({ networkExposure: "nat-outbound" }).where(eq(hosts.id, hostBId));
        try {
          const fleetStatus = await publisher.getEdgeFleetStatus();
          expect(fleetStatus.edges.map((e) => e.hostId)).not.toContain(hostBId);
          expect(fleetStatus.edges.map((e) => e.hostId)).toContain(hostLocalId);
        } finally {
          await db.update(hosts).set({ networkExposure: "public-direct" }).where(eq(hosts.id, hostBId));
        }

        // Verify revoked remote hosts do NOT flip single-node installs into multi-node Edge mode.
        await db.update(hosts).set({ enrollmentStatus: "revoked" }).where(eq(hosts.id, hostAId));
        await db.update(hosts).set({ enrollmentStatus: "revoked" }).where(eq(hosts.id, hostBId));
        try {
          const localOnlySet = await publisher.buildSetForHost(hostLocalId);
          expect(localOnlySet.entries).toEqual(expectedLocalMultiEntries);
          localExecutor.manualTlsSpy.mockClear();
          const idleRes = await publisher.converge();
          expect(idleRes.status).toBe("idle");
        } finally {
          await db.update(hosts).set({ enrollmentStatus: "enrolled" }).where(eq(hosts.id, hostAId));
          await db.update(hosts).set({ enrollmentStatus: "enrolled" }).where(eq(hosts.id, hostBId));
        }
      } finally {
        await db
          .update(hosts)
          .set({ nodeRoles: ["control-plane", "edge", "worker", "data"] })
          .where(eq(hosts.id, hostAId));
        await db.delete(edgeTlsPublishState);
      }
    });

    it("NAT-outbound worker resolves DNS/serverIpv4 from cluster public Edge and uses centralized ACME cert status for remote SiteDomainsApplier", async () => {
      const testClusterId = `cls_nat_edge_${randomUUID().slice(0, 6)}`;
      const edgePublicIp = "203.0.113.10";
      const natWorkerPrivateIp = "172.16.20.105";
      await db.insert(clusters).values({
        id: testClusterId,
        name: "NAT Edge Test Cluster",
        slug: `nat-edge-${randomUUID().slice(0, 6)}`,
        wireguardCidr: "10.99.0.0/24",
      });
      await db
        .update(hosts)
        .set({ clusterId: testClusterId, publicIpv4: edgePublicIp })
        .where(eq(hosts.id, hostLocalId));
      await db
        .update(hosts)
        .set({
          clusterId: testClusterId,
          nodeRoles: ["worker"],
          networkExposure: "nat-outbound",
          ipv4Address: natWorkerPrivateIp,
          publicIpv4: null,
        })
        .where(eq(hosts.id, hostAId));

      try {
        const outbox = { triggerAsync: vi.fn() } as unknown as OutboxWorkerService;
        const dnsPointsToEdge: DnsLookup = { lookup: async () => ({ a: [edgePublicIp], aaaa: [] }) };
        const reconcilerEdge = new DomainReconcilerService(
          dbClient,
          localExecutor,
          dnsPointsToEdge,
          config,
          outbox,
          undefined,
          nodeRouter,
        );
        const mailRelay = {
          customerView: async () => ({ configured: false, senderAddress: null, state: "unconfigured" }),
        } as unknown as MailRelayService;
        const domainsService = new SiteDomainsService(dbClient, localExecutor, reconcilerEdge, mailRelay, nodeRouter);

        const dto = await domainsService.list(siteAId, orgId);
        expect(dto.serverIpv4).toBe(edgePublicIp);

        await db.update(domains).set({ dnsStatus: "unchecked" }).where(eq(domains.id, domainAId));
        await reconcilerEdge.reconcileSite(siteAId, new Date(), { forceDnsCheck: true });
        const [domOk] = await db.select().from(domains).where(eq(domains.id, domainAId));
        expect(domOk?.dnsStatus).toBe("ok");

        const dnsPointsToPrivate: DnsLookup = { lookup: async () => ({ a: [natWorkerPrivateIp], aaaa: [] }) };
        const reconcilerPrivate = new DomainReconcilerService(
          dbClient,
          localExecutor,
          dnsPointsToPrivate,
          config,
          outbox,
          undefined,
          nodeRouter,
        );
        await reconcilerPrivate.reconcileSite(siteAId, new Date(), { forceDnsCheck: true });
        const [domWrong] = await db.select().from(domains).where(eq(domains.id, domainAId));
        expect(domWrong?.dnsStatus).toBe("points_elsewhere");

        // Remote worker reports acmeEnabled=false (panel === null), but centralized ACME broker activated cert in DB.
        await db.delete(operations).where(eq(operations.resourceId, siteAId));
        hostAExecutor.certReportOverride = { acmeEnabled: false };
        await db
          .update(domains)
          .set({
            certMode: "acme",
            certStatus: "active",
            certExpiresAt: new Date(Date.now() + 30 * 86_400_000),
          })
          .where(eq(domains.id, domainAId));
        const enqProvision = await enqueueOperationTransactional(db, {
          organizationId: orgId,
          kind: "site.provision",
          resourceType: "site",
          resourceId: siteAId,
          targetHostId: hostAId,
          lockKey: `site:${siteAId}`,
          steps: [{ key: "finish", label: "Finish" }],
        });
        await transitionOperation(db, enqProvision.operation.id, "processing");
        await db
          .update(operations)
          .set({ status: "succeeded" })
          .where(eq(operations.id, enqProvision.operation.id));
        await db.update(sites).set({ siteUrl: "http://site-a.example.test" }).where(eq(sites.id, siteAId));

        const reconcileSiteSpy = vi.fn(async (_targetSiteId: string) => null);
        const applier = new SiteDomainsApplier(dbClient, localExecutor, config, nodeRouter, {
          reconcileSite: reconcileSiteSpy,
        } as unknown as import("../src/edge/edge-route-reconciler.service.js").EdgeRouteReconcilerService);
        localExecutor.getCertificateStatusSpy.mockClear();
        const enqDom = await enqueueSiteDomainsOperation(db, {
          organizationId: orgId,
          siteId: siteAId,
          targetHostId: hostAId,
        });
        await transitionOperation(db, enqDom.operation.id, "processing");
        await applier.apply(enqDom.operation);

        const [updatedSite] = await db.select().from(sites).where(eq(sites.id, siteAId));
        expect(updatedSite?.siteUrl).toBe("https://site-a.example.test");
        expect(localExecutor.getCertificateStatusSpy).not.toHaveBeenCalled();
        expect(reconcileSiteSpy).toHaveBeenCalledWith(siteAId);
      } finally {
        await db
          .update(hosts)
          .set({ clusterId: null, publicIpv4: null })
          .where(eq(hosts.id, hostLocalId));
        await db
          .update(hosts)
          .set({
            clusterId: null,
            nodeRoles: ["control-plane", "edge", "worker", "data"],
            networkExposure: "public-direct",
            ipv4Address: "198.51.100.11",
            publicIpv4: null,
          })
          .where(eq(hosts.id, hostAId));
        await db.update(sites).set({ siteUrl: "http://site-a.example.test" }).where(eq(sites.id, siteAId));
        await db.delete(clusters).where(eq(clusters.id, testClusterId));
      }
    });

    it("SiteSftpService strict targetHostId scoping, dual local-uds bucket dedup & null-host isolation", async () => {
      const noopAudit: SftpAuditFn = async () => undefined;
      const sftpService = new SiteSftpService(dbClient, localExecutor, config, undefined, nodeRouter);
      const siteLocalRef = { id: siteLocalId, organizationId: orgId, status: "ready" };
      const siteARef = { id: siteAId, organizationId: orgId, status: "ready" };
      const siteBRef = { id: siteBId, organizationId: orgId, status: "ready" };

      const userLocal1 = await sftpService.createUser(siteLocalRef, "locone", noopAudit);
      const userA = await sftpService.createUser(siteARef, "wka", noopAudit);
      const userB = await sftpService.createUser(siteBRef, "wkb", noopAudit);

      // 1. Strict targetHostId scoping: take Host B offline & mark dirty; ensureApplied(true, hostAId) touches ONLY Host A and SUCCEEDS!
      hostBExecutor.online = false;
      await expect(sftpService.createUser(siteBRef, "wkboff", noopAudit)).rejects.toMatchObject({
        code: "NODE_TUNNEL_OFFLINE",
      });

      localExecutor.applySftpAccessSpy.mockClear();
      hostAExecutor.applySftpAccessSpy.mockClear();
      hostBExecutor.applySftpAccessSpy.mockClear();

      await expect(sftpService.ensureApplied(true, hostAId)).resolves.toBeUndefined();
      expect(hostAExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
      expect(hostAExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.username)).toEqual([
        userA.user.username,
      ]);
      expect(hostBExecutor.applySftpAccessSpy).not.toHaveBeenCalled();
      expect(localExecutor.applySftpAccessSpy).not.toHaveBeenCalled();

      // 2. Dual local-uds host dedup: add a second synthetic local-uds host + site with an SFTP user
      const hostLocal2Id = `host_local_mn_2_${randomUUID().slice(0, 6)}`;
      await db.insert(hosts).values({
        id: hostLocal2Id,
        platformInstallationId: installationId,
        name: "Local Secondary UDS",
        hostname: `${hostLocal2Id}.multinode.test`,
        ipv4Address: "198.51.100.2",
        status: "ready",
        hostingMode: "dedicated",
        transportMode: "local-uds",
        enrollmentStatus: "enrolled",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      });
      const allocLocal2 = await allocateHostTransactional(db, {
        hostId: hostLocal2Id,
        organizationId: orgId,
        hostingMode: "dedicated",
      });
      const local2Seed = await seedSite(
        localExecutor,
        allocLocal2.allocation.id,
        `local2-${randomUUID().slice(0, 4)}`,
        `local2-${randomUUID().slice(0, 4)}.example.test`,
      );
      try {
        const userLocal2 = await sftpService.createUser(
          { id: local2Seed.siteId, organizationId: orgId, status: "ready" },
          "loctwo",
          noopAudit,
        );

        // Full forced ensureApplied on local bucket merges BOTH local-uds sites into ONE single call (never clobbering!)
        hostBExecutor.online = true;
        localExecutor.applySftpAccessSpy.mockClear();
        await sftpService.ensureApplied(true);
        expect(localExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
        const appliedLocalUsers = localExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users.map((u) => u.username).sort();
        expect(appliedLocalUsers).toEqual([userLocal1.user.username, userLocal2.user.username].sort());
        expect(appliedLocalUsers).not.toContain(userA.user.username);
        expect(appliedLocalUsers).not.toContain(userB.user.username);

        // 3. Null-host guard: when resolveSiteHost returns null during a mutation (concurrent deletion), NEVER apply remote users to local!
        const resolveSpy = vi.spyOn(nodeRouter, "resolveSiteHost").mockResolvedValueOnce(null);
        localExecutor.applySftpAccessSpy.mockClear();
        try {
          await sftpService.createUser(siteLocalRef, "nullguard", noopAudit);
        } finally {
          resolveSpy.mockRestore();
        }
        expect(localExecutor.applySftpAccessSpy).toHaveBeenCalledTimes(1);
        const nullGuardUsers = localExecutor.applySftpAccessSpy.mock.calls[0]?.[0].users ?? [];
        expect(nullGuardUsers.some((u) => u.siteId === siteAId || u.siteId === siteBId)).toBe(false);
      } finally {
        await db.delete(siteSftpUsers).where(eq(siteSftpUsers.siteId, local2Seed.siteId));
        await db.delete(sites).where(eq(sites.id, local2Seed.siteId));
        await db.delete(hostAllocations).where(eq(hostAllocations.id, allocLocal2.allocation.id));
        await db.delete(hosts).where(eq(hosts.id, hostLocal2Id));
      }
    });

    it("NAT publicIpv4: SiteDomainsService, DomainReconcilerService, and SiteSftpService prefer publicIpv4 over private ipv4Address", async () => {
      const natPublicIp = "203.0.113.77";
      await db
        .update(hosts)
        .set({ networkExposure: "nat-port-forwarded", publicIpv4: natPublicIp })
        .where(eq(hosts.id, hostAId));

      try {
        // 1. SiteDomainsService.list exposes publicIpv4
        const dnsMatchesPublic: DnsLookup = { lookup: async () => ({ a: [natPublicIp], aaaa: [] }) };
        const outbox = { triggerAsync: vi.fn() } as unknown as OutboxWorkerService;
        const reconciler = new DomainReconcilerService(
          dbClient,
          localExecutor,
          dnsMatchesPublic,
          config,
          outbox,
          undefined,
          nodeRouter,
        );
        const mailRelay = {
          customerView: async () => ({ configured: false, senderAddress: null, state: "unconfigured" }),
        } as unknown as MailRelayService;
        const domainsService = new SiteDomainsService(dbClient, localExecutor, reconciler, mailRelay, nodeRouter);

        const domainsDto = await domainsService.list(siteAId, orgId);
        expect(domainsDto.serverIpv4).toBe(natPublicIp);

        // 2. DomainReconcilerService evaluates DNS A-records against publicIpv4 (not private ipv4Address)
        await db.update(domains).set({ dnsStatus: "unchecked" }).where(eq(domains.id, domainAId));
        await reconciler.reconcileSite(siteAId, new Date(), { forceDnsCheck: true });
        const [domOk] = await db.select().from(domains).where(eq(domains.id, domainAId));
        expect(domOk?.dnsStatus).toBe("ok");

        // When DNS points only to the private ipv4Address instead of publicIpv4 -> wrong_target!
        const dnsPrivateOnly: DnsLookup = { lookup: async () => ({ a: ["198.51.100.11"], aaaa: [] }) };
        const reconcilerWrong = new DomainReconcilerService(
          dbClient,
          localExecutor,
          dnsPrivateOnly,
          config,
          outbox,
          undefined,
          nodeRouter,
        );
        await reconcilerWrong.reconcileSite(siteAId, new Date(), { forceDnsCheck: true });
        const [domWrong] = await db.select().from(domains).where(eq(domains.id, domainAId));
        expect(domWrong?.dnsStatus).toBe("points_elsewhere");

        // 3. SiteSftpService.get exposes publicIpv4
        const sftpService = new SiteSftpService(dbClient, localExecutor, config, undefined, nodeRouter);
        const sftpDto = await sftpService.get({ id: siteAId, organizationId: orgId, status: "ready" });
        expect(sftpDto.host).toBe(natPublicIp);
      } finally {
        await db
          .update(hosts)
          .set({ networkExposure: "public-direct", publicIpv4: null })
          .where(eq(hosts.id, hostAId));
      }
    });

    it("Remote phpMyAdmin guard: SiteDatabasesService.list reports phpMyAdminAvailable=false and sign-on/access reject with NOT_SUPPORTED without creating pma_* credentials", async () => {
      const dbService = new SiteDatabasesService(dbClient, localExecutor, config, authz, nodeRouter);
      const siteLocalRef = { id: siteLocalId, organizationId: orgId, status: "ready" };
      const siteARef = { id: siteAId, organizationId: orgId, status: "ready" };
      const actor = makeActor();

      // Local-uds site has phpMyAdminAvailable: true and passes assertPhpMyAdminAccess
      const localList = await dbService.list(siteLocalRef);
      expect(localList.phpMyAdminAvailable).toBe(true);
      await expect(dbService.assertPhpMyAdminAccess(siteLocalRef)).resolves.toBeUndefined();

      // Remote-outbound site has phpMyAdminAvailable: false
      const remoteList = await dbService.list(siteARef);
      expect(remoteList.phpMyAdminAvailable).toBe(false);

      // phpMyAdminSignOn and assertPhpMyAdminAccess reject with NOT_SUPPORTED and make ZERO executor calls (no pma_* credential created!)
      hostAExecutor.siteDatabasesSpy.mockClear();
      await expect(dbService.phpMyAdminSignOn(siteARef, actor)).rejects.toMatchObject({
        code: "NOT_SUPPORTED",
      });
      await expect(dbService.assertPhpMyAdminAccess(siteARef)).rejects.toMatchObject({
        code: "NOT_SUPPORTED",
      });
      expect(hostAExecutor.siteDatabasesSpy).not.toHaveBeenCalled();
    });

    it("Mid-call NODE_TUNNEL_OFFLINE fidelity & SiteWordpressApplier step/lastUpdate/NODE_ENROLLMENT_INVALID handling across all site tools", async () => {
      const SAFE_OFFLINE_MSG = "The server hosting this site is temporarily unavailable. Try again in a moment.";
      const siteBRef = { id: siteBId, organizationId: orgId, status: "ready" };
      const siteBDto = makeManagedSiteDto(siteBId, "site-b");
      const filesActor = makeFilesActor();

      // Helper to assert safe customer-facing NODE_TUNNEL_OFFLINE (no raw hostId, no "outbound tunnel")
      const expectSafeOffline = async (promise: Promise<unknown>) => {
        let caught: unknown;
        try {
          await promise;
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ControlPlaneError);
        const cpe = caught as ControlPlaneError;
        expect(cpe.code).toBe("NODE_TUNNEL_OFFLINE");
        expect(cpe.retryable).toBe(true);
        expect(cpe.message).toBe(SAFE_OFFLINE_MSG);
        expect(cpe.message).not.toContain(hostBId);
        expect(cpe.message.toLowerCase()).not.toContain("outbound tunnel");
      };

      // 1. SiteFilesService + resolveSiteFilesServiceId mid-call disconnect -> retryable NODE_TUNNEL_OFFLINE (NOT 422 NOT_SUPPORTED)
      const filesService = new SiteFilesService(dbClient, localExecutor, config, nodeRouter);
      hostBExecutor.online = false;
      await expectSafeOffline(
        resolveSiteFilesServiceId(db, hostBExecutor, config, siteBRef, { isRemote: true }),
      );
      await expectSafeOffline(filesService.list(siteBRef, filesActor, { path: "" }));
      await expectSafeOffline(
        filesService.enqueueArchive(siteBRef, filesActor, {
          body: { paths: ["index.php"], to: "mid.zip" },
          idempotencyKey: `idem_mid_drop_${randomUUID()}`,
        }),
      );

      // 2. SiteDatabasesService mid-call disconnect -> retryable NODE_TUNNEL_OFFLINE (NOT NOT_SUPPORTED)
      const dbService = new SiteDatabasesService(dbClient, localExecutor, config, authz, nodeRouter);
      await expectSafeOffline(dbService.list(siteBRef));

      // 3. SiteWordpressService.assertUsable mid-call disconnect -> retryable NODE_TUNNEL_OFFLINE (NOT NOT_SUPPORTED)
      const wpService = new SiteWordpressService(dbClient, localExecutor, config, nodeRouter);
      await expectSafeOffline(wpService.assertUsable(siteBDto));

      // 4. SiteWordpressImportService.get on offline remote node -> retryable NODE_TUNNEL_OFFLINE (NOT available: false)
      const importService = new SiteWordpressImportService(dbClient, localExecutor, config, wpService, nodeRouter);
      await expectSafeOffline(importService.get(siteBDto));

      // And mid-call drop during import.stat after initial availability check -> still throws NODE_TUNNEL_OFFLINE
      hostBExecutor.online = true;
      hostBExecutor.siteFilesSpy.mockRejectedValueOnce(
        new ExecutorIpcClientError("tunnel lost mid-stat", "NODE_TUNNEL_OFFLINE", 503, false),
      );
      await expectSafeOffline(importService.get(siteBDto));

      // 5. AdminTerminalService.open mid-call disconnect -> retryable NODE_TUNNEL_OFFLINE (NOT DOCKER_ENGINE_UNAVAILABLE)
      const terminalService = new AdminTerminalService(dbClient, localExecutor, config, authz, undefined, nodeRouter);
      hostBExecutor.online = false;
      await expectSafeOffline(
        terminalService.open(makeAuthContext(), createMockRequest(), siteBId, { code: "000000" }),
      );

      // 6. SiteWordpressApplier.#applyUpdate: closes update & settle steps, writes lastUpdate + finished audit, preserves NODE_TUNNEL_OFFLINE & NODE_ENROLLMENT_INVALID
      const backupsApplier = new SiteBackupsApplier(dbClient, localExecutor, config);
      const wpApplier = new SiteWordpressApplier(backupsApplier, dbClient, localExecutor, config, nodeRouter);

      // 6a. NODE_TUNNEL_OFFLINE during #applyUpdate
      hostBExecutor.online = false;
      const enqOffline = await enqueueOperationTransactional(db, {
        organizationId: orgId,
        kind: "site.wordpress.update",
        resourceType: "site",
        resourceId: siteBId,
        targetHostId: hostBId,
        lockKey: `site:${siteBId}`,
        steps: [...SITE_WORDPRESS_UPDATE_STEPS],
        outboxPayload: { siteId: siteBId, target: { scope: "core" } },
      });
      await transitionOperation(db, enqOffline.operation.id, "processing");
      await expectSafeOffline(wpApplier.apply(enqOffline.operation));

      const offlineSteps = await db
        .select()
        .from(operationSteps)
        .where(eq(operationSteps.operationId, enqOffline.operation.id));
      expect(offlineSteps.find((s) => s.key === "update")?.status).toBe("failed");
      expect(offlineSteps.find((s) => s.key === "settle")?.status).toBe("failed");
      const [offlineOp] = await db.select().from(operations).where(eq(operations.id, enqOffline.operation.id));
      expect(offlineOp?.status).toBe("failed");
      expect(offlineOp?.errorCode).toBe("NODE_TUNNEL_OFFLINE");
      const offlineState = await getSiteWordpressState(db, { organizationId: orgId, siteId: siteBId });
      expect(offlineState?.lastUpdate).toMatchObject({
        operationId: enqOffline.operation.id,
        status: "failed",
        problem: "interrupted",
      });
      const offlineAudits = (await db.select().from(auditEvents)).filter(
        (a) =>
          a.action === "site.wordpress.update.finished" &&
          (a.details as { operationId?: string }).operationId === enqOffline.operation.id,
      );
      expect(offlineAudits).toHaveLength(1);

      // 6b. NODE_ENROLLMENT_INVALID during #applyUpdate (revoked Host B) -> NEVER downgraded to INTERNAL_ERROR!
      await db.update(hosts).set({ enrollmentStatus: "revoked" }).where(eq(hosts.id, hostBId));
      try {
        const enqRevoked = await enqueueOperationTransactional(db, {
          organizationId: orgId,
          kind: "site.wordpress.update",
          resourceType: "site",
          resourceId: siteBId,
          targetHostId: hostBId,
          lockKey: `site:${siteBId}`,
          steps: [...SITE_WORDPRESS_UPDATE_STEPS],
          outboxPayload: { siteId: siteBId, target: { scope: "core" } },
        });
        await transitionOperation(db, enqRevoked.operation.id, "processing");
        await expect(wpApplier.apply(enqRevoked.operation)).rejects.toMatchObject({
          code: "NODE_ENROLLMENT_INVALID",
        });

        const revokedSteps = await db
          .select()
          .from(operationSteps)
          .where(eq(operationSteps.operationId, enqRevoked.operation.id));
        expect(revokedSteps.find((s) => s.key === "update")?.status).toBe("failed");
        expect(revokedSteps.find((s) => s.key === "settle")?.status).toBe("failed");
        const [revokedOp] = await db.select().from(operations).where(eq(operations.id, enqRevoked.operation.id));
        expect(revokedOp?.status).toBe("failed");
        expect(revokedOp?.errorCode).toBe("NODE_ENROLLMENT_INVALID");
        const revokedState = await getSiteWordpressState(db, { organizationId: orgId, siteId: siteBId });
        expect(revokedState?.lastUpdate).toMatchObject({
          operationId: enqRevoked.operation.id,
          status: "failed",
          problem: "interrupted",
        });
      } finally {
        await db.update(hosts).set({ enrollmentStatus: "enrolled" }).where(eq(hosts.id, hostBId));
      }
    });
  });
});
