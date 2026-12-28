import "reflect-metadata";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { isAbsolute } from "node:path";
import { NestFactory } from "@nestjs/core";
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from "@nestjs/platform-fastify";
import {
  LEGACY_SITE_TYPE,
  NOTIFICATION_PASS_INTERVAL_MS,
  findForbiddenPublicDtoKeys,
  isPrivateWireguardIpv4,
  type AppFeatureFlags,
  type IpcSigningKey,
  type RuntimeBackend,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  builtInAppTemplateItems,
  createDatabaseClient,
  ensureBuiltInAppTemplates,
  ensurePresetRolesAndPermissions,
  ensureWordpressTemplate,
  eq,
  hosts,
  isNotNull,
  isNull,
  parseSecretsMasterKey,
  repairLegacyBackupCopies,
  repairOrphanedAppStackStatusesTransactional,
  requestAudit,
  seedPhase1Dataset,
  sites,
  takeBackAppStacksOfPanelRestoreTransactional,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  InMemoryDockerSimulatorAdapter,
  SignedDockerExecutorIpcClient,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { Phase1DisabledDockerExecutor } from "@hosting-panel/executor-contracts";
import {
  InMemoryHostSimulatorAdapter,
  SignedHostAgentIpcClient,
} from "@hosting-panel/host-agent";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import type { DnsLookup } from "./sites/dns-check.js";
import type { TlsValidatorOptions } from "./certificates/tls-certificate-validator.js";
import { AcmeBrokerService, type AcmeBrokerOptions } from "./certificates/acme-broker.service.js";
import { EdgeDnsFailoverService, type DnsRecordSyncPort } from "./dns/edge-dns-failover.service.js";
import {
  DEFAULT_EDGE_DNS_RECONCILE_INTERVAL_MS,
  EdgeDnsReconcilerService,
  type EdgeDnsReconcilerOptions,
} from "./dns/edge-dns-reconciler.service.js";
import type { DnsProviderHttpOptions } from "./dns/providers/index.js";
import {
  DEFAULT_EDGE_ROUTE_RECONCILE_INTERVAL_MS,
  EdgeRouteReconcilerService,
  type EdgeRouteReconcilerOptions,
} from "./edge/edge-route-reconciler.service.js";
import { DomainReconcilerService } from "./sites/domain-reconciler.service.js";
import { SiteSftpService } from "./sites/site-sftp.service.js";
import { MailRelayService } from "./mail/mail-relay.service.js";
import { NotificationDispatchService } from "./notifications/notification-dispatch.service.js";
import type { OutboundHttpPort } from "./notifications/outbound-http.js";
import { DnsProviderService } from "./certificates/dns-provider.service.js";
import { BackupSchedulerService } from "./backups/backup-scheduler.service.js";
import {
  DEFAULT_WARM_FAILOVER_SYNC_TICK_MS,
  WarmFailoverSyncSchedulerService,
} from "./backups/warm-failover-sync-scheduler.service.js";
import { TlsPublishService } from "./certificates/tls-publish.service.js";
import { SiteBackupsApplier } from "./backups/site-backups-applier.js";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { Phase1DisabledHostAgent } from "@hosting-panel/host-agent-contracts";
import type { FastifyInstance } from "fastify";
import { AppModule } from "./app.module.js";
import { AppStackObserverService } from "./app-stacks/app-stack-observer.service.js";
import { APP_STACK_TASK_SCHEDULE_INTERVAL_MS, AppStackTaskSchedulerService } from "./app-stacks/app-stack-task-scheduler.service.js";
import { AuthzContextService } from "./auth/authz-context.service.js";
import { ImpersonationService } from "./auth/impersonation.service.js";
import { ChangeRequestsService } from "./auth/change-requests.service.js";
import { OidcService } from "./auth/oidc.service.js";
import { deferMalformedBody } from "./common/deferred-body-error.js";
import { setRawJsonBody } from "./common/raw-body.js";
import {
  DEFAULT_BREAKGLASS_KEY_FILE,
  parseBreakglassSigningKey,
} from "./cli/break-glass.js";
import {
  ControlPlaneError,
  resolveRequestId,
  sanitizePublicErrorMessage,
} from "./common/control-plane.error.js";
import { loadOrCreateControlPlaneIdentity } from "./nodes/control-plane-identity.js";
import {
  startAcmeChallengeListener,
  startNodeBridgeListener,
  type NodeBridgeListenerHandle,
} from "./nodes/node-bridge-listener.js";
import type {
  NodeProvisioningServiceOptions,
  SshTransportAdapter,
} from "./nodes/node-provisioning.service.js";
import { NodeRouterService } from "./nodes/node-router.service.js";
import { NodeTunnelHubService } from "./nodes/node-tunnel-hub.service.js";
import { WireguardReconcilerService } from "./nodes/wireguard-reconciler.service.js";
import {
  ControlPlaneLeaderService,
  DEFAULT_CONTROL_PLANE_LEASE_TTL_MS,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "./runtime/control-plane-leader.service.js";
import { DriftReconcilerService } from "./runtime/drift-reconciler.service.js";
import { AdminTerminalService, TERMINAL_SWEEP_INTERVAL_MS } from "./terminal/admin-terminal.service.js";
import { FirewallService } from "./firewall/firewall.service.js";
import {
  DEFAULT_FENCING_LEASE_RENEW_INTERVAL_MS,
  FencingLeaseReconcilerService,
} from "./ha/fencing-lease-reconciler.service.js";
import {
  DEFAULT_QUORUM_OBSERVER_INTERVAL_MS,
  QuorumObserverLoopService,
} from "./ha/quorum-observer-loop.service.js";
import { OutboxWorkerService } from "./runtime/outbox-worker.service.js";
import type { ControlPlaneRuntimeConfig } from "./tokens.js";

const DEFAULT_EXECUTOR_SOCKET = "/run/hosting-panel/executor.sock";
const DEFAULT_HOST_AGENT_SOCKET = "/run/hosting-panel/host-agent.sock";
const DEFAULT_IPC_KEY_FILE = "/etc/hosting-panel/ipc.key";
const DEFAULT_SECRETS_MASTER_KEY_FILE = "/etc/hosting-panel/secrets-master.key";
const DEFAULT_JWT_SIGNING_KEY_FILE = "/etc/hosting-panel/jwt-signing.pem";

const DEV_FALLBACK_MASTER_KEY = createHash("sha256")
  .update("hosting-panel-dev-simulator-secrets-master-key-v1")
  .digest();

function resolveRuntimeBackend(options?: CreateControlPlaneAppOptions): RuntimeBackend {
  if (
    options?.runtimeBackend === "disabled" ||
    options?.runtimeBackend === "local-simulator" ||
    options?.runtimeBackend === "linux-systemd"
  ) {
    return options.runtimeBackend;
  }

  const envBackend = process.env["HP_RUNTIME_BACKEND"]?.trim();
  if (
    envBackend === "disabled" ||
    envBackend === "local-simulator" ||
    envBackend === "linux-systemd"
  ) {
    return envBackend;
  }

  if (
    options?.dockerExecutor?.isRuntimeAvailable ||
    options?.hostAgent?.isRuntimeAvailable
  ) {
    return "local-simulator";
  }

  return "disabled";
}

async function resolveLinuxIpcSigningKey(): Promise<IpcSigningKey> {
  const keyId = process.env["HP_IPC_KEY_ID"]?.trim() || "ipc-v1";
  const inlineKey = (
    process.env["HP_IPC_KEY"] ??
    process.env["HP_IPC_HMAC_SECRET"] ??
    process.env["HP_IPC_SECRET"]
  )?.trim();

  let secretMaterial: string;
  if (inlineKey && inlineKey.length > 0) {
    secretMaterial = inlineKey;
  } else {
    const keyFile = process.env["HP_IPC_KEY_FILE"]?.trim() || DEFAULT_IPC_KEY_FILE;
    const content = await readFile(keyFile, "utf8");
    secretMaterial = content.trim();
  }

  if (!secretMaterial || Buffer.byteLength(secretMaterial, "utf8") < 32) {
    throw new Error(
      "Linux systemd runtime backend requires an IPC HMAC signing key of at least 32 bytes (HP_IPC_KEY or HP_IPC_KEY_FILE).",
    );
  }

  return {
    keyId,
    algorithm: "hmac-sha256",
    secret: secretMaterial,
  };
}

export async function resolveSecretsMasterKey(
  runtimeBackend: RuntimeBackend,
  explicitKey?: string | Buffer | Uint8Array,
): Promise<Buffer> {
  if (explicitKey !== undefined) {
    return parseSecretsMasterKey(explicitKey);
  }

  const envKey = process.env["HP_SECRETS_MASTER_KEY"]?.trim();
  if (envKey && envKey.length > 0) {
    return parseSecretsMasterKey(envKey);
  }

  const envKeyFile = process.env["HP_SECRETS_MASTER_KEY_FILE"]?.trim();
  if (envKeyFile && envKeyFile.length > 0) {
    const raw = (await readFile(envKeyFile, "utf8")).trim();
    return parseSecretsMasterKey(raw);
  }

  if (runtimeBackend === "linux-systemd") {
    const raw = (await readFile(DEFAULT_SECRETS_MASTER_KEY_FILE, "utf8")).trim();
    return parseSecretsMasterKey(raw);
  }

  // The fallback key is the same in every copy of the source: whatever is sealed under it is open to anyone.
  if (process.env["NODE_ENV"] === "production") {
    throw new Error(
      "Refusing to start with NODE_ENV=production and no secrets master key: " +
        "set HP_SECRETS_MASTER_KEY_FILE (the path of a file that holds the key) or HP_SECRETS_MASTER_KEY. " +
        "The built-in development key is only for runs without NODE_ENV=production.",
    );
  }

  return Buffer.from(DEV_FALLBACK_MASTER_KEY);
}

async function resolveBreakglassSigningKey(
  runtimeBackend: RuntimeBackend,
  explicitKey?: string | Buffer | Uint8Array,
): Promise<Uint8Array | undefined> {
  if (explicitKey !== undefined) {
    return parseBreakglassSigningKey(explicitKey);
  }

  const envKey = process.env["HP_BREAKGLASS_KEY"]?.trim();
  if (envKey && envKey.length > 0) {
    return parseBreakglassSigningKey(envKey);
  }

  const envKeyFile = process.env["HP_BREAKGLASS_KEY_FILE"]?.trim();
  if (envKeyFile && envKeyFile.length > 0) {
    const raw = await readFile(envKeyFile, "utf8");
    return parseBreakglassSigningKey(raw);
  }

  if (runtimeBackend === "linux-systemd") {
    try {
      const raw = await readFile(DEFAULT_BREAKGLASS_KEY_FILE, "utf8");
      return parseBreakglassSigningKey(raw);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "EACCES") {
        return undefined;
      }
      throw err;
    }
  }

  return undefined;
}

async function resolveJwtSigningKeyPem(
  runtimeBackend: RuntimeBackend,
  explicitPem?: string,
): Promise<string | null> {
  if (explicitPem !== undefined) {
    if (explicitPem.trim() === "") throw new Error("JWT signing key must not be empty.");
    return explicitPem;
  }
  if (runtimeBackend !== "linux-systemd") {
    return null;
  }
  const keyFile =
    process.env["HP_JWT_SIGNING_KEY_FILE"]?.trim() || DEFAULT_JWT_SIGNING_KEY_FILE;
  // Missing/unreadable file throws: production must not fall back to an ephemeral key.
  const pem = await readFile(keyFile, "utf8");
  if (pem.trim() === "") throw new Error(`JWT signing key file ${keyFile} is empty.`);
  return pem;
}

export interface CreateControlPlaneAppOptions {
  readonly host?: string;
  readonly port?: number;
  readonly listen?: boolean;
  readonly databaseClient?: DatabaseClient;
  readonly seedPhase1?: boolean;
  readonly runtimeBackend?: RuntimeBackend;
  readonly dockerExecutor?: DockerExecutorPort;
  readonly hostAgent?: HostAgentPort;
  readonly dnsLookup?: DnsLookup;
  /** Tests only: the certificate validator's clock and trust anchors. No environment variable widens them. */
  readonly tlsValidatorOptions?: TlsValidatorOptions;
  /** Tests only: centralized ACME broker directory/fetch overrides. */
  readonly acmeBrokerOptions?: AcmeBrokerOptions;
  /** Optional pluggable DNS record sync port for multi-A DNS failover. */
  readonly dnsRecordSyncPort?: DnsRecordSyncPort;
  readonly liveDnsSyncOptions?: DnsProviderHttpOptions;
  readonly edgeDnsReconcileIntervalMs?: number | null;
  readonly edgeDnsReconcilerOptions?: EdgeDnsReconcilerOptions;
  /** Tests only: HCP-SPEC-005 feature switches; production passes nothing, so they are those of the runtime backend. No environment variable sets them. */
  readonly appFeatures?: Partial<AppFeatureFlags>;
  /** Tests only: image allowlist rows for HCP-STACK/v1 validation; production passes nothing. No environment variable sets it. */
  readonly appTemplateValidation?: AppTemplateValidationOptions;
  /** Tests only: what stands in for the calls a notification makes to the outside. No environment variable sets it. */
  readonly notificationOutbound?: OutboundHttpPort;
  readonly secretsMasterKey?: string | Buffer | Uint8Array;
  readonly breakglassSigningKey?: string | Buffer | Uint8Array;
  readonly jwtSigningKeyPem?: string;
  readonly autoProcessOutbox?: boolean;
  readonly outboxPollIntervalMs?: number | null;
  readonly driftReconcileIntervalMs?: number | null;
  readonly domainReconcileIntervalMs?: number | null;
  readonly mailRelayRetryIntervalMs?: number | null;
  readonly sftpRetryIntervalMs?: number | null;
  readonly backupScheduleIntervalMs?: number | null;
  readonly warmFailoverSyncIntervalMs?: number | null;
  readonly fencingLeaseIntervalMs?: number | null;
  readonly quorumObserverIntervalMs?: number | null;
  /** Manual TLS converge tick (also the hourly expiry audit); null turns the loop off. */
  readonly tlsConvergeIntervalMs?: number | null;
  /** The pass of the notifications; null turns the loop off. No environment variable sets it. */
  readonly notificationsIntervalMs?: number | null;
  readonly terminalSweepIntervalMs?: number | null;
  /** The pass that queues the tasks of applications that are due (ADR-0042); null turns the loop off. */
  readonly appTaskScheduleIntervalMs?: number | null;
  readonly panelDump?: ControlPlaneRuntimeConfig["panelDump"];
  readonly recoverUnknownOnStart?: boolean;
  readonly oidcIssuer?: string;
  readonly oidcAudience?: string;
  readonly enableDevOidc?: boolean;
  readonly corsOrigin?: string | boolean;
  readonly controlPlaneHa?: boolean;
  readonly controlPlaneIdentityKeyFile?: string | null;
  readonly controlPlaneEd25519PrivateKeyPem?: string;
  readonly controlPlaneWireguardPublicKey?: string | null;
  readonly internalNodeBindHost?: string | null;
  readonly wireguardAcmeBindHost?: string | null;
  readonly acmeHttp01Port?: number;
  readonly edgeRouteReconcileIntervalMs?: number | null;
  readonly edgeRouteReconcilerOptions?: EdgeRouteReconcilerOptions;
  readonly sshTransportAdapter?: SshTransportAdapter;
  readonly nodeProvisioningOptions?: NodeProvisioningServiceOptions;
}

export interface ControlPlaneAppHandle {
  readonly nestApp: NestFastifyApplication;
  readonly fastify: FastifyInstance;
  readonly baseUrl: string | null;
  readonly internalNodeBaseUrl: string | null;
  readonly acmeChallengeBaseUrl: string | null;
  readonly port: number | null;
  readonly runtimeBackend: RuntimeBackend;
  readonly dbClient: DatabaseClient;
  readonly dockerExecutor: DockerExecutorPort;
  readonly hostAgent: HostAgentPort;
  readonly oidc: OidcService;
  readonly authz: AuthzContextService;
  readonly outboxWorker: OutboxWorkerService;
  readonly driftReconciler: DriftReconcilerService;
  readonly domainReconciler: DomainReconcilerService;
  readonly mailRelay: MailRelayService;
  readonly dnsProvider: DnsProviderService;
  readonly siteSftp: SiteSftpService;
  readonly backupScheduler: BackupSchedulerService;
  readonly warmFailoverSyncScheduler: WarmFailoverSyncSchedulerService;
  readonly fencingLeaseReconciler: FencingLeaseReconcilerService;
  readonly quorumObserverLoop: QuorumObserverLoopService;
  readonly tlsPublish: TlsPublishService;
  readonly acmeBroker: AcmeBrokerService;
  readonly edgeDnsFailover: EdgeDnsFailoverService;
  readonly edgeDnsReconciler: EdgeDnsReconcilerService;
  readonly edgeRouteReconciler: EdgeRouteReconcilerService;
  readonly notifications: NotificationDispatchService;
  readonly controlPlaneLeader: ControlPlaneLeaderService;
  readonly nodeTunnelHub: NodeTunnelHubService;
  readonly nodeRouter: NodeRouterService;
  close(): Promise<void>;
}

/**
 * Validates `HP_ACME_HTTP01_PORT` when set and non-empty so invalid configuration fails fast
 * at startup instead of silently falling back to the main API port.
 */
export function parseStrictAcmeHttp01PortEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!/^[1-9]\d{0,4}$/.test(trimmed)) {
    throw new Error(
      `Invalid HP_ACME_HTTP01_PORT value '${trimmed}': expected an integer between 1 and 65535.`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid HP_ACME_HTTP01_PORT value '${trimmed}': expected an integer between 1 and 65535.`,
    );
  }
  return parsed;
}

export async function createControlPlaneApp(
  options?: CreateControlPlaneAppOptions,
): Promise<ControlPlaneAppHandle> {
  const host = options?.host ?? process.env["API_HOST"] ?? "127.0.0.1";
  const shouldListen = options?.listen ?? true;
  const requestedPort =
    options?.port ??
    (process.env["API_PORT"] ? Number.parseInt(process.env["API_PORT"], 10) : 0);

  // Demo data uses a published password/TOTP seed and dev OIDC mints tokens for any user: never in production.
  const seedDemo = options?.seedPhase1 ?? process.env["HP_SEED_DEMO"] === "true";
  const enableDevOidc = options?.enableDevOidc ?? process.env["ENABLE_DEV_OIDC"] === "true";
  if (process.env["NODE_ENV"] === "production" && (seedDemo || enableDevOidc)) {
    throw new Error(
      `Refusing to start with NODE_ENV=production and ${seedDemo ? "HP_SEED_DEMO" : "ENABLE_DEV_OIDC"} enabled: ` +
        "these are development-only flags. Unset them (or run without NODE_ENV=production).",
    );
  }

  const runtimeBackend = resolveRuntimeBackend(options);
  const secretsMasterKey = await resolveSecretsMasterKey(
    runtimeBackend,
    options?.secretsMasterKey,
  );
  const breakglassSigningKey = await resolveBreakglassSigningKey(
    runtimeBackend,
    options?.breakglassSigningKey,
  );
  const jwtSigningKeyPem = await resolveJwtSigningKeyPem(
    runtimeBackend,
    options?.jwtSigningKeyPem,
  );
  const controlPlaneIdentity = await loadOrCreateControlPlaneIdentity({
    ...(options?.controlPlaneIdentityKeyFile !== undefined
      ? { keyFilePath: options.controlPlaneIdentityKeyFile }
      : {}),
    ...(options?.controlPlaneEd25519PrivateKeyPem !== undefined
      ? { privateKeyPem: options.controlPlaneEd25519PrivateKeyPem }
      : {}),
    ...(options?.controlPlaneWireguardPublicKey !== undefined
      ? { wireguardPublicKey: options.controlPlaneWireguardPublicKey }
      : {}),
  });

  let dockerExecutor = options?.dockerExecutor;
  let hostAgent = options?.hostAgent;

  if (!dockerExecutor || !hostAgent) {
    if (runtimeBackend === "disabled") {
      dockerExecutor = dockerExecutor ?? new Phase1DisabledDockerExecutor();
      hostAgent = hostAgent ?? new Phase1DisabledHostAgent();
    } else if (runtimeBackend === "local-simulator") {
      dockerExecutor = dockerExecutor ?? new InMemoryDockerSimulatorAdapter();
      hostAgent = hostAgent ?? new InMemoryHostSimulatorAdapter();
    } else {
      const signingKey = await resolveLinuxIpcSigningKey();
      const executorSocketPath =
        process.env["HP_EXECUTOR_SOCKET_PATH"]?.trim() ||
        process.env["HP_EXECUTOR_SOCKET"]?.trim() ||
        DEFAULT_EXECUTOR_SOCKET;
      const hostAgentSocketPath =
        process.env["HP_HOST_AGENT_SOCKET_PATH"]?.trim() ||
        process.env["HP_HOST_AGENT_SOCKET"]?.trim() ||
        DEFAULT_HOST_AGENT_SOCKET;

      dockerExecutor =
        dockerExecutor ??
        new SignedDockerExecutorIpcClient({
          signingKey,
          transport: "uds",
          socketPath: executorSocketPath,
        });
      hostAgent =
        hostAgent ??
        new SignedHostAgentIpcClient({
          signingKey,
          socketPath: hostAgentSocketPath,
        });
    }
  }

  const ownsDatabaseClient = options?.databaseClient === undefined;
  const databaseUrl = process.env["DATABASE_URL"];
  const dbClient =
    options?.databaseClient ??
    (databaseUrl && databaseUrl.trim().length > 0
      ? createDatabaseClient({
          mode: "postgres",
          connectionString: databaseUrl.trim(),
        })
      : createDatabaseClient({ mode: "pglite" }));

  if (ownsDatabaseClient) {
    await dbClient.migrate();
    await ensureWordpressTemplate(dbClient.db);
    // A built-in whose slug another template holds is left out instead of stopping the start: one warning per slug.
    for (const slug of await ensureBuiltInAppTemplates(dbClient.db, builtInAppTemplateItems())) {
      console.warn(
        JSON.stringify({
          event: "app_template_built_in_skipped",
          slug,
          message:
            "Another application template holds this slug, so the built-in template was not added. Rename the other template in the administrator's template page; the next start adds the built-in.",
        }),
      );
    }
    await ensurePresetRolesAndPermissions(dbClient.db);
  }
  // A release rolled back by hp-update writes sites with a PHP version and no type: give them the legacy one.
  await dbClient.db.update(sites).set({ siteType: LEGACY_SITE_TYPE }).where(and(isNotNull(sites.phpVersion), isNull(sites.siteType)));
  // The same rollback can leave backups without a copies ledger or an S3 target row: rebuild both (idempotent).
  await repairLegacyBackupCopies(dbClient.db);
  // Stacks left busy by an operation that no longer runs (API stopped mid-step) get a settled status (idempotent).
  await repairOrphanedAppStackStatusesTransactional(dbClient.db);
  // An upgrade or a rollback that hp-restore-panel.sql marked PANEL_RESTORED goes back to the revision it replaced, before
  // any request is served (idempotent). A failure on one application is logged by id and code and stops neither start nor the rest.
  const panelRestoreTakeBack = await takeBackAppStacksOfPanelRestoreTransactional(dbClient.db);
  for (const failure of panelRestoreTakeBack.failed) {
    console.warn(JSON.stringify({ event: "app_stack_panel_restore_takeback_failed", stackId: failure.stackId, code: failure.code }));
  }

  const oidcIssuer =
    options?.oidcIssuer ?? process.env["OIDC_ISSUER"] ?? "https://auth.hcp.local";
  const oidcAudience = options?.oidcAudience ?? "hosting-panel-api";

  if (seedDemo) {
    await seedPhase1Dataset(dbClient.db, secretsMasterKey);
  }

  const autoProcessOutbox = options?.autoProcessOutbox ?? true;
  const defaultBackgroundInterval =
    shouldListen && runtimeBackend !== "disabled" ? 5_000 : null;
  const outboxPollIntervalMs =
    options?.outboxPollIntervalMs !== undefined
      ? options.outboxPollIntervalMs
      : defaultBackgroundInterval;
  const envDriftIntervalRaw = process.env["HP_DRIFT_RECONCILE_INTERVAL_MS"]?.trim();
  const parsedEnvDriftInterval =
    envDriftIntervalRaw && /^\d+$/.test(envDriftIntervalRaw)
      ? Number.parseInt(envDriftIntervalRaw, 10)
      : undefined;
  const driftReconcileIntervalMs =
    options?.driftReconcileIntervalMs !== undefined
      ? options.driftReconcileIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? (parsedEnvDriftInterval ?? 15_000)
        : null;

  const envDomainIntervalRaw = process.env["HP_DOMAIN_RECONCILE_INTERVAL_MS"]?.trim();
  const domainReconcileIntervalMs =
    options?.domainReconcileIntervalMs !== undefined
      ? options.domainReconcileIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? (envDomainIntervalRaw && /^\d+$/.test(envDomainIntervalRaw)
            ? Number.parseInt(envDomainIntervalRaw, 10)
            : 60_000)
        : null;

  const envMailRelayIntervalRaw = process.env["HP_MAIL_RELAY_RETRY_INTERVAL_MS"]?.trim();
  const mailRelayRetryIntervalMs =
    options?.mailRelayRetryIntervalMs !== undefined
      ? options.mailRelayRetryIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? (envMailRelayIntervalRaw && /^\d+$/.test(envMailRelayIntervalRaw)
            ? Number.parseInt(envMailRelayIntervalRaw, 10)
            : 60_000)
        : null;

  const envSftpIntervalRaw = process.env["HP_SFTP_RETRY_INTERVAL_MS"]?.trim();
  const sftpRetryIntervalMs =
    options?.sftpRetryIntervalMs !== undefined
      ? options.sftpRetryIntervalMs
      : shouldListen && runtimeBackend === "linux-systemd"
        ? (envSftpIntervalRaw && /^\d+$/.test(envSftpIntervalRaw)
            ? Number.parseInt(envSftpIntervalRaw, 10)
            : 60_000)
        : null;

  const envBackupScheduleRaw = process.env["HP_BACKUP_SCHEDULE_INTERVAL_MS"]?.trim();
  const backupScheduleIntervalMs =
    options?.backupScheduleIntervalMs !== undefined
      ? options.backupScheduleIntervalMs
      : shouldListen && runtimeBackend === "linux-systemd"
        ? (envBackupScheduleRaw && /^\d+$/.test(envBackupScheduleRaw)
            ? Number.parseInt(envBackupScheduleRaw, 10)
            : 5_000)
        : null;

  const envWarmFailoverSyncRaw = process.env["HP_WARM_FAILOVER_SYNC_INTERVAL_MS"]?.trim();
  const parsedEnvWarmFailoverSyncInterval =
    envWarmFailoverSyncRaw && /^\d+$/.test(envWarmFailoverSyncRaw)
      ? Number.parseInt(envWarmFailoverSyncRaw, 10)
      : undefined;
  const warmFailoverSyncIntervalMs =
    options?.warmFailoverSyncIntervalMs !== undefined
      ? options.warmFailoverSyncIntervalMs
      : shouldListen && runtimeBackend === "linux-systemd"
        ? (parsedEnvWarmFailoverSyncInterval ?? DEFAULT_WARM_FAILOVER_SYNC_TICK_MS)
        : null;

  const envFencingLeaseIntervalRaw = process.env["HP_FENCING_LEASE_INTERVAL_MS"]?.trim();
  const parsedEnvFencingLeaseInterval =
    envFencingLeaseIntervalRaw && /^\d+$/.test(envFencingLeaseIntervalRaw)
      ? Number.parseInt(envFencingLeaseIntervalRaw, 10)
      : undefined;
  const fencingLeaseIntervalMs =
    options?.fencingLeaseIntervalMs !== undefined
      ? options.fencingLeaseIntervalMs
      : shouldListen && runtimeBackend === "linux-systemd"
        ? (parsedEnvFencingLeaseInterval ?? DEFAULT_FENCING_LEASE_RENEW_INTERVAL_MS)
        : null;

  const envQuorumObserverIntervalRaw = process.env["HP_QUORUM_OBSERVER_INTERVAL_MS"]?.trim();
  const parsedEnvQuorumObserverInterval =
    envQuorumObserverIntervalRaw && /^\d+$/.test(envQuorumObserverIntervalRaw)
      ? Number.parseInt(envQuorumObserverIntervalRaw, 10)
      : undefined;
  const quorumObserverIntervalMs =
    options?.quorumObserverIntervalMs !== undefined
      ? options.quorumObserverIntervalMs
      : shouldListen && runtimeBackend === "linux-systemd"
        ? (parsedEnvQuorumObserverInterval ?? DEFAULT_QUORUM_OBSERVER_INTERVAL_MS)
        : null;

  const envTlsIntervalRaw = process.env["HP_TLS_CONVERGE_INTERVAL_MS"]?.trim();
  const tlsConvergeIntervalMs =
    options?.tlsConvergeIntervalMs !== undefined
      ? options.tlsConvergeIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? (envTlsIntervalRaw && /^\d+$/.test(envTlsIntervalRaw) ? Number.parseInt(envTlsIntervalRaw, 10) : 60_000)
        : null;

  const envEdgeRouteIntervalRaw = process.env["HP_EDGE_ROUTE_RECONCILE_INTERVAL_MS"]?.trim();
  const parsedEnvEdgeRouteInterval =
    envEdgeRouteIntervalRaw && /^\d+$/.test(envEdgeRouteIntervalRaw)
      ? Number.parseInt(envEdgeRouteIntervalRaw, 10)
      : undefined;
  const edgeRouteReconcileIntervalMs =
    options?.edgeRouteReconcileIntervalMs !== undefined
      ? options.edgeRouteReconcileIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? (parsedEnvEdgeRouteInterval ?? DEFAULT_EDGE_ROUTE_RECONCILE_INTERVAL_MS)
        : null;

  const envEdgeDnsIntervalRaw = process.env["HP_EDGE_DNS_RECONCILE_INTERVAL_MS"]?.trim();
  const parsedEnvEdgeDnsInterval =
    envEdgeDnsIntervalRaw && /^\d+$/.test(envEdgeDnsIntervalRaw)
      ? Number.parseInt(envEdgeDnsIntervalRaw, 10)
      : undefined;
  const edgeDnsReconcileIntervalMs =
    options?.edgeDnsReconcileIntervalMs !== undefined
      ? options.edgeDnsReconcileIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? (parsedEnvEdgeDnsInterval ?? DEFAULT_EDGE_DNS_RECONCILE_INTERVAL_MS)
        : null;

  const explicitWireguardAcmeBindHost = options?.wireguardAcmeBindHost !== undefined;
  const wireguardAcmeBindHost = (
    explicitWireguardAcmeBindHost
      ? options.wireguardAcmeBindHost
      : process.env["HP_API_WIREGUARD_BIND_ADDRESS"]
  )?.trim() || "";
  if (shouldListen && wireguardAcmeBindHost.length > 0) {
    const isAllowedLoopbackTestHost =
      explicitWireguardAcmeBindHost &&
      process.env["NODE_ENV"] !== "production" &&
      (wireguardAcmeBindHost === "127.0.0.1" || wireguardAcmeBindHost === "::1");
    if (!isPrivateWireguardIpv4(wireguardAcmeBindHost) && !isAllowedLoopbackTestHost) {
      throw new Error(
        `Refusing to bind WireGuard ACME challenge listener to non-private address '${wireguardAcmeBindHost}'.`,
      );
    }
  }

  const parsedEnvAcmePort =
    options?.acmeHttp01Port === undefined
      ? parseStrictAcmeHttp01PortEnv(process.env["HP_ACME_HTTP01_PORT"])
      : undefined;
  const configuredAcmePort =
    options?.acmeHttp01Port !== undefined ? options.acmeHttp01Port : parsedEnvAcmePort;
  const validConfiguredAcmePort =
    configuredAcmePort !== undefined &&
    Number.isInteger(configuredAcmePort) &&
    configuredAcmePort >= 1 &&
    configuredAcmePort <= 65535
      ? configuredAcmePort
      : undefined;
  const privateWireguardAcmeBindHost =
    wireguardAcmeBindHost.length > 0 && isPrivateWireguardIpv4(wireguardAcmeBindHost)
      ? wireguardAcmeBindHost
      : undefined;
  const resolvedEdgeRouteReconcilerOptions: EdgeRouteReconcilerOptions | undefined =
    options?.edgeRouteReconcilerOptions !== undefined ||
    privateWireguardAcmeBindHost !== undefined ||
    validConfiguredAcmePort !== undefined
      ? {
          ...(privateWireguardAcmeBindHost !== undefined
            ? { wireguardBindHost: privateWireguardAcmeBindHost }
            : {}),
          ...(validConfiguredAcmePort !== undefined ? { acmePort: validConfiguredAcmePort } : {}),
          ...(options?.edgeRouteReconcilerOptions ?? {}),
        }
      : undefined;

  const notificationsIntervalMs =
    options?.notificationsIntervalMs !== undefined
      ? options.notificationsIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? NOTIFICATION_PASS_INTERVAL_MS
        : null;

  // No environment variable: one pass a minute wherever the panel runs applications.
  const appTaskScheduleIntervalMs =
    options?.appTaskScheduleIntervalMs !== undefined
      ? options.appTaskScheduleIntervalMs
      : shouldListen && runtimeBackend !== "disabled"
        ? APP_STACK_TASK_SCHEDULE_INTERVAL_MS
        : null;

  const panelDumpDir = process.env["HP_PANEL_DUMP_DIR"]?.trim();
  const panelDump =
    options?.panelDump !== undefined
      ? options.panelDump
      : panelDumpDir && isAbsolute(panelDumpDir) && databaseUrl?.trim()
        ? { dir: panelDumpDir, databaseUrl: databaseUrl.trim() }
        : null;

  const runtimeConfig: ControlPlaneRuntimeConfig = {
    oidcIssuer,
    oidcAudience,
    enableDevOidc,
    runtimeBackend,
    secretsMasterKey,
    ...(breakglassSigningKey !== undefined ? { breakglassSigningKey } : {}),
    jwtSigningKeyPem,
    autoProcessOutbox,
    outboxPollIntervalMs,
    driftReconcileIntervalMs,
    domainReconcileIntervalMs,
    mailRelayRetryIntervalMs,
    sftpRetryIntervalMs,
    backupScheduleIntervalMs,
    panelDump,
  };

  const fastifyAdapter = new FastifyAdapter({
    logger: false,
    trustProxy: false,
    // Fastify's default, set on purpose: a certificate upload is at most 512 KiB and the 413 answer relies on it.
    bodyLimit: 1_048_576,
  });

  const fastifyInstance = fastifyAdapter.getInstance();

  fastifyInstance.addHook("onRoute", (routeOptions) => {
    const configLimit = (routeOptions.config as { bodyLimit?: unknown } | undefined)?.bodyLimit;
    if (typeof configLimit === "number" && Number.isInteger(configLimit) && configLimit > 0) {
      routeOptions.bodyLimit = configLimit;
    }
  });

  // Tolerate empty bodies when Content-Type: application/json is sent on POST endpoints
  if (fastifyInstance.hasContentTypeParser("application/json")) {
    fastifyInstance.removeContentTypeParser("application/json");
  }
  fastifyInstance.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      const rawText = typeof body === "string" ? body : "";
      setRawJsonBody(req, rawText);
      const text = rawText.trim();
      if (text.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(text));
      } catch {
        // Answered 400 only after the route has authorised the caller (#17).
        done(null, deferMalformedBody(req));
      }
    },
  );

  fastifyInstance.addHook("onRequest", (request, reply, done) => {
    const requestId = resolveRequestId(request);
    reply.header("X-Request-ID", requestId);
    requestAudit.run({}, done);
  });

  // Cover sensitive reads and attempts that never reached a domain audit writer. Never copy a URL or payload.
  fastifyInstance.addHook("onSend", async (request, reply, payload) => {
    const scope = requestAudit.getStore();
    const visit = scope?.impersonation;
    if (!scope || !visit) return payload;
    const { method } = request;
    const route = request.routeOptions.url ?? "";
    const { statusCode } = reply;
    const read = method === "GET" || method === "HEAD";
    const sensitive = /\/(files|logs|secrets|databases|managed-services|sftp|backups|tls-certificates|members|notifications|wordpress|runs)(\/|$)/.test(route);
    try {
      if (statusCode >= 400 || (!scope.recorded && (!read || sensitive))) {
        const denied = statusCode === 401 || statusCode === 403 || statusCode === 404;
        if (denied && (scope.recorded || !(await authz.isDeniedRowAllowed(visit.operatorUserId)))) return payload;
        const outcome = denied ? "denied" : statusCode >= 400 ? "failed" : "succeeded";
        const { siteId, stackId } = statusCode < 400 ? request.params as { siteId?: string; stackId?: string } : {};
        await appendAuditEvent(dbClient.db, {
          actorId: visit.operatorUserId,
          action: read ? "admin.impersonation.read" : "admin.impersonation.request",
          targetType: siteId ? "site" : stackId ? "app_stack" : "user",
          targetId: siteId ?? stackId ?? visit.impersonatedUserId,
          details: { method, route, statusCode, outcome },
        });
      }
    } catch {
      throw new ControlPlaneError("INTERNAL_ERROR", "Could not record impersonation activity.");
    } finally {
      delete scope.impersonation;
    }
    return payload;
  });

  // Public DTO security boundary: block accidental leakage of internal/forbidden keys
  fastifyInstance.addHook("preSerialization", async (request, _reply, payload) => {
    const routeUrl = request.url.split("?")[0] ?? "";
    // Token-issuing endpoints legitimately return an accessToken; TOTP setup returns the one-time secret.
    if (
      routeUrl === "/v1/dev/auth/token" ||
      routeUrl === "/v1/auth/login" ||
      (request.method === "POST" && routeUrl === "/v1/admin/impersonation") ||
      routeUrl === "/v1/me/totp/setup"
    ) {
      return payload;
    }
    const forbidden = findForbiddenPublicDtoKeys(payload);
    if (forbidden.length > 0) {
      throw new ControlPlaneError(
        "INTERNAL_ERROR",
        `Response blocked by public DTO security boundary: ${forbidden.join(", ")}`,
      );
    }
    return payload;
  });

  const nestApp = await NestFactory.create<NestFastifyApplication>(
    AppModule.register({
      config: runtimeConfig,
      dbClient,
      dockerExecutor,
      hostAgent,
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      ...(options?.tlsValidatorOptions ? { tlsValidatorOptions: options.tlsValidatorOptions } : {}),
      ...(options?.acmeBrokerOptions ? { acmeBrokerOptions: options.acmeBrokerOptions } : {}),
      ...(options?.dnsRecordSyncPort ? { dnsRecordSyncPort: options.dnsRecordSyncPort } : {}),
      ...(options?.liveDnsSyncOptions !== undefined
        ? { liveDnsSyncOptions: options.liveDnsSyncOptions }
        : {}),
      ...(options?.edgeDnsReconcilerOptions !== undefined
        ? { edgeDnsReconcilerOptions: options.edgeDnsReconcilerOptions }
        : {}),
      ...(options?.appFeatures ? { appFeatures: options.appFeatures } : {}),
      ...(options?.appTemplateValidation ? { appTemplateValidation: options.appTemplateValidation } : {}),
      ...(options?.notificationOutbound ? { notificationOutbound: options.notificationOutbound } : {}),
      controlPlaneIdentity,
      ...(options?.controlPlaneHa !== undefined
        ? { controlPlaneLeaderOptions: { enabled: options.controlPlaneHa } }
        : {}),
      ...(options?.sshTransportAdapter !== undefined
        ? { sshTransportAdapter: options.sshTransportAdapter }
        : {}),
      ...(options?.nodeProvisioningOptions !== undefined
        ? { nodeProvisioningOptions: options.nodeProvisioningOptions }
        : {}),
      ...(resolvedEdgeRouteReconcilerOptions !== undefined
        ? { edgeRouteReconcilerOptions: resolvedEdgeRouteReconcilerOptions }
        : {}),
    }),
    fastifyAdapter,
    { logger: false, bodyParser: false },
  );

  if (options?.corsOrigin !== undefined) {
    nestApp.enableCors({
      origin: options.corsOrigin,
      credentials: true,
    });
  }

  const authz = nestApp.get(AuthzContextService);
  let baseUrl: string | null = null;
  let boundPort: number | null = null;
  let nodeBridgeListener: NodeBridgeListenerHandle | null = null;
  let acmeChallengeListener: NodeBridgeListenerHandle | null = null;

  if (shouldListen) {
    await nestApp.listen(requestedPort, host);
    const addr = fastifyInstance.server.address() as AddressInfo | null;
    if (addr && typeof addr === "object") {
      boundPort = addr.port;
      baseUrl = `http://${host}:${String(boundPort)}`;
    }
    const rawInternalBindHost =
      options?.internalNodeBindHost !== undefined
        ? options.internalNodeBindHost
        : process.env["HP_API_INTERNAL_BIND_ADDRESS"];
    const internalBindHost = rawInternalBindHost?.trim() || "";
    if (
      internalBindHost.length > 0 &&
      internalBindHost !== host &&
      host !== "0.0.0.0" &&
      host !== "::"
    ) {
      const bridgePort = requestedPort === 0 ? 0 : (boundPort ?? requestedPort);
      nodeBridgeListener = await startNodeBridgeListener(
        fastifyInstance,
        internalBindHost,
        bridgePort,
      );
    }
    if (wireguardAcmeBindHost.length > 0) {
      const acmePort = configuredAcmePort ?? (boundPort ?? requestedPort);
      const conflictsWithMain =
        acmePort !== 0 &&
        acmePort === boundPort &&
        (wireguardAcmeBindHost === host || host === "0.0.0.0" || host === "::");
      const conflictsWithBridge =
        acmePort !== 0 &&
        nodeBridgeListener !== null &&
        acmePort === nodeBridgeListener.port &&
        wireguardAcmeBindHost === internalBindHost;
      if (!conflictsWithMain && !conflictsWithBridge) {
        acmeChallengeListener = await startAcmeChallengeListener(
          fastifyInstance,
          wireguardAcmeBindHost,
          acmePort,
        );
      }
    }
  } else {
    await nestApp.init();
    await fastifyInstance.ready();
  }

  const oidc = nestApp.get(OidcService);
  const outboxWorker = nestApp.get(OutboxWorkerService);
  const driftReconciler = nestApp.get(DriftReconcilerService);
  const domainReconciler = nestApp.get(DomainReconcilerService);
  const appStackObserver = nestApp.get(AppStackObserverService);
  const appStackTaskScheduler = nestApp.get(AppStackTaskSchedulerService);
  const mailRelay = nestApp.get(MailRelayService);
  const dnsProvider = nestApp.get(DnsProviderService);
  const siteSftp = nestApp.get(SiteSftpService);
  const backupScheduler = nestApp.get(BackupSchedulerService);
  const warmFailoverSyncScheduler = nestApp.get(WarmFailoverSyncSchedulerService);
  const fencingLeaseReconciler = nestApp.get(FencingLeaseReconcilerService);
  const quorumObserverLoop = nestApp.get(QuorumObserverLoopService);
  const impersonation = nestApp.get(ImpersonationService);
  const changeRequests = nestApp.get(ChangeRequestsService);
  const terminal = nestApp.get(AdminTerminalService);
  const tlsPublish = nestApp.get(TlsPublishService);
  const acmeBroker = nestApp.get(AcmeBrokerService);
  const edgeDnsFailover = nestApp.get(EdgeDnsFailoverService);
  const edgeDnsReconciler = nestApp.get(EdgeDnsReconcilerService);
  const edgeRouteReconciler = nestApp.get(EdgeRouteReconcilerService);
  const wireguardReconciler = nestApp.get(WireguardReconcilerService);
  const notifications = nestApp.get(NotificationDispatchService);
  const firewall = nestApp.get(FirewallService);
  const controlPlaneLeader = nestApp.get(ControlPlaneLeaderService);
  const nodeTunnelHub = nestApp.get(NodeTunnelHubService);
  const nodeRouter = nestApp.get(NodeRouterService);

  if (options?.recoverUnknownOnStart ?? runtimeBackend !== "disabled") {
    // A recovery that throws as a whole never stops the start: it is logged by code, and the timer's passes go on.
    await runWithLeaderIfEnabled(
      controlPlaneLeader,
      "loop:outbox-recovery",
      DEFAULT_CONTROL_PLANE_LEASE_TTL_MS,
      () => outboxWorker.recoverUnknownOperations(),
    ).catch((err: unknown) => outboxWorker.reportPassFailure("recovery", err));
    await nestApp.get(SiteBackupsApplier).panel.sweepStaleDumps().catch(() => undefined);
  }

  const unsubscribeTunnelEvents = nodeTunnelHub.onStreamChange((event) => {
    if (event.component === "host-agent" && event.state === "connected") {
      void dbClient.db
        .select({ clusterId: hosts.clusterId })
        .from(hosts)
        .where(eq(hosts.id, event.hostId))
        .limit(1)
        .then(([row]) =>
          row?.clusterId ? wireguardReconciler.reconcileCluster(row.clusterId) : undefined,
        )
        .catch(() => undefined);
      return;
    }
    if (event.component === "docker-executor") {
      void edgeRouteReconciler.reconcileHost(event.hostId).catch(() => undefined);
      void edgeDnsReconciler.reconcileHost(event.hostId).catch((err: unknown) => {
        console.warn(
          JSON.stringify({
            component: "hp-api",
            event: "edge_dns_reconcile_failed",
            hostId: event.hostId,
            error: sanitizePublicErrorMessage(
              err instanceof Error ? err.message : "Edge DNS reconciliation failed.",
            ).slice(0, 300),
          }),
        );
      });
      if (event.state === "connected") {
        void dbClient.db
          .select({
            clusterId: hosts.clusterId,
            nodeRoles: hosts.nodeRoles,
            networkExposure: hosts.networkExposure,
            enrollmentStatus: hosts.enrollmentStatus,
          })
          .from(hosts)
          .where(eq(hosts.id, event.hostId))
          .limit(1)
          .then(([row]) => {
            if (
              row &&
              row.enrollmentStatus === "enrolled" &&
              row.nodeRoles.includes("edge") &&
              row.networkExposure !== "nat-outbound"
            ) {
              // Push existing cluster TLS certs when an enrolled remote Edge connects its executor tunnel.
              return tlsPublish.publishToEdgeFleet(row.clusterId ?? undefined);
            }
            return undefined;
          })
          .catch(() => undefined);
      }
    }
  });

  if (edgeRouteReconcileIntervalMs !== null && edgeRouteReconcileIntervalMs > 0) {
    edgeRouteReconciler.startBackgroundLoop(edgeRouteReconcileIntervalMs);
  }
  if (edgeDnsReconcileIntervalMs !== null && edgeDnsReconcileIntervalMs > 0) {
    edgeDnsReconciler.startBackgroundLoop(edgeDnsReconcileIntervalMs);
  }
  outboxWorker.startBackgroundLoop();
  if (driftReconcileIntervalMs !== null && driftReconcileIntervalMs > 0) {
    void runWithLeaderIfEnabled(
      controlPlaneLeader,
      "loop:drift-reconciler",
      loopLeaseTtlMs(driftReconcileIntervalMs),
      () => driftReconciler.reconcileAllOnce(),
    ).catch(() => undefined);
  }
  driftReconciler.startBackgroundLoop();
  domainReconciler.startBackgroundLoop();
  appStackObserver.startBackgroundLoop();
  appStackTaskScheduler.startBackgroundLoop(appTaskScheduleIntervalMs);
  mailRelay.startBackgroundLoop();
  dnsProvider.startBackgroundLoop(mailRelayRetryIntervalMs);
  if (runtimeBackend !== "disabled") void firewall.syncAtStart();
  siteSftp.startBackgroundLoop();
  backupScheduler.startBackgroundLoop(backupScheduleIntervalMs);
  if (warmFailoverSyncIntervalMs !== null && warmFailoverSyncIntervalMs > 0) {
    warmFailoverSyncScheduler.startBackgroundLoop(warmFailoverSyncIntervalMs);
  }
  if (fencingLeaseIntervalMs !== null && fencingLeaseIntervalMs > 0) {
    fencingLeaseReconciler.startBackgroundLoop(fencingLeaseIntervalMs);
  }
  if (quorumObserverIntervalMs !== null && quorumObserverIntervalMs > 0) {
    quorumObserverLoop.startBackgroundLoop(quorumObserverIntervalMs);
  }
  tlsPublish.startBackgroundLoop(tlsConvergeIntervalMs);
  if (shouldListen && runtimeBackend === "linux-systemd") acmeBroker.startRenewalLoop();
  notifications.startBackgroundLoop(notificationsIntervalMs);
  impersonation.startBackgroundLoop();
  changeRequests.startBackgroundLoop();
  terminal.startBackgroundLoop(options?.terminalSweepIntervalMs !== undefined ? options.terminalSweepIntervalMs : TERMINAL_SWEEP_INTERVAL_MS);

  let isClosed = false;

  return {
    nestApp,
    fastify: fastifyInstance,
    baseUrl,
    internalNodeBaseUrl: nodeBridgeListener?.baseUrl ?? null,
    acmeChallengeBaseUrl: acmeChallengeListener?.baseUrl ?? null,
    port: boundPort,
    runtimeBackend,
    dbClient,
    dockerExecutor,
    hostAgent,
    oidc,
    authz,
    outboxWorker,
    driftReconciler,
    domainReconciler,
    mailRelay,
    dnsProvider,
    siteSftp,
    backupScheduler,
    warmFailoverSyncScheduler,
    fencingLeaseReconciler,
    quorumObserverLoop,
    tlsPublish,
    acmeBroker,
    edgeDnsFailover,
    edgeDnsReconciler,
    edgeRouteReconciler,
    notifications,
    controlPlaneLeader,
    nodeTunnelHub,
    nodeRouter,
    async close(): Promise<void> {
      if (isClosed) {
        return;
      }
      isClosed = true;

      // Unsubscribe before closeAll so shutdown disconnects do not trigger reconciliations on a closing DB.
      unsubscribeTunnelEvents();
      edgeRouteReconciler.stopBackgroundLoop();
      edgeDnsReconciler.stopBackgroundLoop();
      await fencingLeaseReconciler.stop();
      await quorumObserverLoop.stop();
      // Close tunnels first so in-flight remote edge RPCs unblock immediately before awaiting reconciler stops.
      nodeTunnelHub.closeAll();
      await edgeRouteReconciler.stop();
      await edgeDnsReconciler.stop();
      await impersonation.stop();
      await changeRequests.stop();
      await acmeBroker.stop();
      await controlPlaneLeader.releaseAll();
      await terminal.stop();
      await notifications.stop();
      await firewall.stop();
      await warmFailoverSyncScheduler.stop();
      await backupScheduler.stop();
      await tlsPublish.stop();
      await outboxWorker.stop();
      await driftReconciler.stop();
      await domainReconciler.stop();
      await appStackObserver.stop();
      await appStackTaskScheduler.stop();
      await mailRelay.stop();
      await dnsProvider.stop();
      await siteSftp.stop();
      if (acmeChallengeListener) {
        await acmeChallengeListener.close();
      }
      if (nodeBridgeListener) {
        await nodeBridgeListener.close();
      }
      await nestApp.close();
      if (ownsDatabaseClient) {
        await dbClient.close();
      }
    },
  };
}
