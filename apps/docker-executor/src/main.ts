import { createPublicKey } from "node:crypto";
import dns from "node:dns";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getWorkspaceMetadata } from "@hosting-panel/config";
import {
  DEFAULT_PHPMYADMIN_PORT,
  NODE_ROLES,
  type IpcVerificationKey,
  type NodeRole,
  type RuntimeBackend,
} from "@hosting-panel/contracts";
import { isInvokedDirectly } from "@hosting-panel/contracts/invoked-directly";
import {
  DEFAULT_DOCKER_SOCKET_PATH,
  DEFAULT_SECRETS_ROOT_DIR,
  DockerEngineSocketAdapter,
} from "./docker-engine-adapter.js";
import {
  DEFAULT_BACKUP_KEY_FILE,
  DEFAULT_BACKUP_LOCAL_ROOT,
  DEFAULT_BACKUP_WORK_DIR,
  DEFAULT_PANEL_DUMP_DIR,
} from "./backup-runner.js";
import { validateLocalRepoRoot } from "./local-target-guard.js";
import { DEFAULT_PHPMYADMIN_CONFIG_DIR } from "./phpmyadmin-platform.js";
import { DEFAULT_SITE_FILES_DIR } from "./site-files-program.js";
import { ensureSiteFilesProgram } from "./site-types/index.js";
import { DEFAULT_SITE_MAIL_DIR, ensureSiteMailFiles } from "./site-mail.js";
import {
  DEFAULT_EXECUTOR_SOCKET_PATH,
  DEFAULT_EXECUTOR_VERSION,
  DockerExecutorIpcServer,
  type IngressCapableDockerExecutor,
  type IpcTransportMode,
} from "./server.js";
import { OutboundExecutorTunnelClient } from "./outbound-connector.js";
import { InMemoryDockerSimulatorAdapter } from "./simulator-adapter.js";
import {
  DEFAULT_INGRESS_HTTP_PORT,
  DEFAULT_INGRESS_ROOT_DIR,
  DEFAULT_TRAEFIK_IMAGE,
  ExecutorCodedError,
  buildPanelDynamicYaml,
  buildTraefikStaticYaml,
  type PanelIngressConfig,
} from "./traefik-config.js";

const PANEL_INGRESS_RETRY_MS = 60_000;
const PANEL_CERTIFICATE_GATE_MS = 5 * 60_000;
const SHARED_DATABASE_RETRY_MS = 60_000;
const SFTP_ENSURE_RETRY_MS = 60_000;
const REFUSED_SFTP_PORTS = new Set([22, 80, 443]);
const REFUSED_PHPMYADMIN_PORTS = new Set([22, 80, 443, 2222, 3000, 4000, 5432]);

function parsePortFromEnv(
  env: NodeJS.ProcessEnv,
  envKey: string,
  refusedPorts: ReadonlySet<number>,
  refusedLabel: string,
): number | undefined {
  const raw = env[envKey]?.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new ExecutorCodedError(
      `${envKey} must be an integer between 1 and 65535`,
      "VALIDATION_ERROR",
    );
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ExecutorCodedError(
      `${envKey} must be an integer between 1 and 65535`,
      "VALIDATION_ERROR",
    );
  }
  if (refusedPorts.has(port)) {
    throw new ExecutorCodedError(
      `${envKey} cannot be ${refusedLabel}`,
      "VALIDATION_ERROR",
    );
  }
  return port;
}

export function parseSftpPortFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  return parsePortFromEnv(env, "HP_SFTP_PORT", REFUSED_SFTP_PORTS, "22, 80, or 443");
}

export function parsePhpMyAdminPortFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return (
    parsePortFromEnv(
      env,
      "HP_PHPMYADMIN_PORT",
      REFUSED_PHPMYADMIN_PORTS,
      "22, 80, 443, 2222, 3000, 4000, or 5432",
    ) ?? DEFAULT_PHPMYADMIN_PORT
  );
}

const VALID_NODE_ROLES: ReadonlySet<string> = new Set(NODE_ROLES);

export interface ExecutorBootProfile {
  readonly roles: ReadonlySet<NodeRole>;
  readonly networkExposure: string;
  readonly shouldEnsureIngressProxy: boolean;
  readonly isPureEdgeNode: boolean;
}

/** Parses comma-separated HP_NODE_ROLES against the closed NodeRole set, warning on unknown tokens. */
export function parseNodeRolesFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<NodeRole> {
  const raw = env["HP_NODE_ROLES"] ?? "";
  const roles = new Set<NodeRole>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (token.length === 0) {
      continue;
    }
    if (VALID_NODE_ROLES.has(token)) {
      roles.add(token as NodeRole);
    } else {
      console.warn(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "unknown_node_role_ignored",
          role: token.slice(0, 32),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }
  return roles;
}

/** Computes which local platform services boot for this node role and exposure profile. */
export function resolveExecutorBootProfile(
  env: NodeJS.ProcessEnv,
  panel: PanelIngressConfig | null,
): ExecutorBootProfile {
  const roles = parseNodeRolesFromEnv(env);
  const networkExposure = (env["HP_NETWORK_EXPOSURE"] ?? "").trim() || "public-direct";
  const shouldEnsureIngressProxy =
    Boolean(panel) || (roles.has("edge") && networkExposure !== "nat-outbound");
  const isPureEdgeNode =
    !panel && roles.size > 0 && roles.has("edge") && !roles.has("worker") && !roles.has("data");
  return { roles, networkExposure, shouldEnsureIngressProxy, isPureEdgeNode };
}

/** Empty HP_PANEL_HOSTNAME ⇒ null (panel ingress disabled). Invalid values are logged and disable it too. */
export function parsePanelIngressConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PanelIngressConfig | null {
  const hostname = env.HP_PANEL_HOSTNAME?.trim() ?? "";
  if (hostname.length === 0) {
    return null;
  }
  const rawApiUpstreamPort = env.HP_PANEL_API_UPSTREAM_PORT?.trim();
  const panel: PanelIngressConfig = {
    hostname,
    ipv4: env.HP_PANEL_IPV4?.trim() ?? "",
    acmeEmail: env.HP_ACME_EMAIL?.trim() || null,
    acmeStaging: env.HP_ACME_STAGING?.trim().toLowerCase() === "true",
    acmeCaServer: env.HP_ACME_CA_SERVER?.trim() || null,
    acmeCaCertFile: env.HP_ACME_CA_CERT_FILE?.trim() || null,
    upstreamPort: Number(env.HP_PANEL_UPSTREAM_PORT?.trim() || 3000),
    ...(rawApiUpstreamPort ? { apiUpstreamPort: Number(rawApiUpstreamPort) } : {}),
  };
  try {
    // Fail here rather than inside ensureIngressProxy, which would also block site ingress.
    buildPanelDynamicYaml(panel);
    buildTraefikStaticYaml(panel);
  } catch (err) {
    console.error(
      JSON.stringify({
        component: "hp-docker-executor",
        status: "panel_ingress_config_invalid",
        code: (err as { code?: string } | null)?.code ?? "VALIDATION_ERROR",
        timestamp: new Date().toISOString(),
      }),
    );
    return null;
  }
  return panel;
}

const DEFAULT_IPC_KEY_FILE = "/etc/hosting-panel/ipc.key";

export async function loadExecutorVerificationKeyringFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Readonly<Record<string, IpcVerificationKey>>> {
  const explicitKeyId = env.HP_IPC_KEY_ID?.trim();
  const primaryKeyId = explicitKeyId && explicitKeyId.length > 0 ? explicitKeyId : "ipc-v1";

  const keyring: Record<string, IpcVerificationKey> = {};
  const cpPubKeyFile = env.HP_CP_ED25519_PUBKEY_FILE?.trim();
  const cpKeyId = env.HP_CP_ED25519_KEY_ID?.trim();

  if (cpPubKeyFile) {
    let cpPubKeyPem: string;
    try {
      cpPubKeyPem = (await readFile(cpPubKeyFile, "utf8")).trim();
    } catch {
      throw new ExecutorCodedError(
        "Failed to load Control Plane Ed25519 public key file",
        "UNAUTHENTICATED",
      );
    }
    try {
      const keyObj = createPublicKey(cpPubKeyPem);
      if (keyObj.asymmetricKeyType !== "ed25519") {
        throw new Error("not ed25519");
      }
    } catch {
      throw new ExecutorCodedError(
        "Configured Control Plane Ed25519 public key is invalid",
        "UNAUTHENTICATED",
      );
    }
    if (cpKeyId) {
      keyring[cpKeyId] = {
        keyId: cpKeyId,
        algorithm: "ed25519",
        publicKey: cpPubKeyPem,
      };
    } else {
      for (const fallbackId of ["cp-ed25519-v1", "ed25519-v1", "ipc-v1", "default"] as const) {
        keyring[fallbackId] = {
          keyId: fallbackId,
          algorithm: "ed25519",
          publicKey: cpPubKeyPem,
        };
      }
    }
  }

  let rawMaterial: string | null = null;
  const inlineEd25519Pem = env.HP_IPC_ED25519_PUBLIC_KEY_PEM?.trim();
  const ed25519File = env.HP_IPC_ED25519_PUBLIC_KEY_FILE?.trim();
  const inlineSecret = (
    env.HP_IPC_KEY ??
    env.HP_IPC_HMAC_SECRET ??
    env.HP_IPC_SECRET
  )?.trim();
  const keyFile = env.HP_IPC_KEY_FILE?.trim();
  const hasExplicitIpcSource = Boolean(inlineEd25519Pem || ed25519File || inlineSecret || keyFile);

  if (inlineEd25519Pem) {
    rawMaterial = inlineEd25519Pem;
  } else if (ed25519File) {
    rawMaterial = (await readFile(ed25519File, "utf8")).trim();
  } else if (inlineSecret) {
    rawMaterial = inlineSecret;
  } else if (hasExplicitIpcSource || Object.keys(keyring).length === 0) {
    const targetFile = keyFile && keyFile.length > 0 ? keyFile : DEFAULT_IPC_KEY_FILE;
    try {
      rawMaterial = (await readFile(targetFile, "utf8")).trim();
    } catch {
      throw new ExecutorCodedError(
        "Failed to load required IPC authentication key material",
        "UNAUTHENTICATED",
      );
    }
  } else {
    try {
      rawMaterial = (await readFile(DEFAULT_IPC_KEY_FILE, "utf8")).trim();
    } catch {
      rawMaterial = null;
    }
  }

  if (rawMaterial !== null) {
    if (rawMaterial.length === 0) {
      throw new ExecutorCodedError(
        "Configured IPC authentication key material is empty",
        "UNAUTHENTICATED",
      );
    }

    const buildKey = (keyId: string): IpcVerificationKey => {
      if (rawMaterial.startsWith("-----BEGIN PUBLIC KEY-----")) {
        return {
          keyId,
          algorithm: "ed25519",
          publicKey: rawMaterial,
        };
      }
      return {
        keyId,
        algorithm: "hmac-sha256",
        secret: rawMaterial,
      };
    };

    if (!(primaryKeyId in keyring)) {
      keyring[primaryKeyId] = buildKey(primaryKeyId);
    }

    if (!explicitKeyId && primaryKeyId !== "default" && !("default" in keyring)) {
      keyring.default = buildKey("default");
    }
  }

  if (Object.keys(keyring).length === 0) {
    throw new ExecutorCodedError(
      "Failed to load required IPC authentication key material",
      "UNAUTHENTICATED",
    );
  }

  return Object.freeze(keyring);
}

export async function createOutboundExecutorTunnelFromEnv(
  server: DockerExecutorIpcServer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OutboundExecutorTunnelClient | null> {
  const controlPlaneUrl = env.HP_CONTROL_PLANE_URL?.trim() ?? "";
  const nodeId = env.HP_NODE_ID?.trim() ?? "";
  const nodeKeyFile = env.HP_NODE_ED25519_KEY_FILE?.trim() ?? "";
  const cpPubKeyFile = env.HP_CP_ED25519_PUBKEY_FILE?.trim() ?? "";
  const cpKeyId = env.HP_CP_ED25519_KEY_ID?.trim() ?? "";

  if (!controlPlaneUrl && !nodeId && !nodeKeyFile) {
    return null;
  }

  const hasCpKeyConfig = Boolean(
    cpPubKeyFile ||
      cpKeyId ||
      env.HP_IPC_ED25519_PUBLIC_KEY_FILE?.trim() ||
      env.HP_IPC_ED25519_PUBLIC_KEY_PEM?.trim(),
  );

  if (!controlPlaneUrl || !nodeId || !nodeKeyFile || !hasCpKeyConfig) {
    throw new ExecutorCodedError(
      "Incomplete outbound tunnel configuration: HP_CONTROL_PLANE_URL, HP_NODE_ID, HP_NODE_ED25519_KEY_FILE, and HP_CP_ED25519_PUBKEY_FILE (or HP_CP_ED25519_KEY_ID) are required together",
      "VALIDATION_ERROR",
    );
  }

  let privateKeyPem: string;
  try {
    privateKeyPem = (await readFile(nodeKeyFile, "utf8")).trim();
  } catch {
    throw new ExecutorCodedError(
      "Failed to load Node Ed25519 private key file",
      "UNAUTHENTICATED",
    );
  }

  const nodeKeyId = env.HP_NODE_ED25519_KEY_ID?.trim() || nodeId;
  return new OutboundExecutorTunnelClient({
    server,
    controlPlaneUrl,
    nodeId,
    nodeSigningKey: {
      keyId: nodeKeyId,
      algorithm: "ed25519",
      privateKey: privateKeyPem,
    },
  });
}

export async function bootstrapDockerExecutorDaemon(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DockerExecutorIpcServer> {
  const metadata = getWorkspaceMetadata("phase-2");
  const keyring = await loadExecutorVerificationKeyringFromEnv(env);

  const rawBackend = (env.HP_EXECUTOR_BACKEND ?? env.HP_RUNTIME_BACKEND ?? "linux-systemd")
    .trim()
    .toLowerCase();
  const useSimulator = rawBackend === "simulator" || rawBackend === "local-simulator";
  const runtimeBackend: RuntimeBackend = useSimulator ? "local-simulator" : "linux-systemd";

  const secretsRootDir =
    env.HP_SECRETS_ROOT_DIR?.trim() ||
    env.HP_SECRETS_TMPFS_DIR?.trim() ||
    DEFAULT_SECRETS_ROOT_DIR;
  const legacyDynamicDir = env.HP_TRAEFIK_DYNAMIC_DIR?.trim();
  const resolvedLegacyIngressRoot =
    legacyDynamicDir && legacyDynamicDir.length > 0
      ? path.basename(path.resolve(legacyDynamicDir)) === "dynamic"
        ? path.dirname(path.resolve(legacyDynamicDir))
        : path.resolve(legacyDynamicDir)
      : "";
  const ingressRootDir =
    env.HP_INGRESS_ROOT_DIR?.trim() ||
    resolvedLegacyIngressRoot ||
    DEFAULT_INGRESS_ROOT_DIR;
  const traefikImage = env.HP_TRAEFIK_IMAGE?.trim() || DEFAULT_TRAEFIK_IMAGE;
  const rawIngressPort = env.HP_INGRESS_HTTP_PORT ?? env.HP_TRAEFIK_HTTP_PORT;
  const ingressHttpPort = rawIngressPort
    ? Number(rawIngressPort)
    : DEFAULT_INGRESS_HTTP_PORT;
  const rawIngressHttpsPort = env.HP_INGRESS_HTTPS_PORT?.trim();
  const ingressHttpsPort = rawIngressHttpsPort ? Number(rawIngressHttpsPort) : undefined;
  if (
    ingressHttpsPort !== undefined &&
    (!Number.isInteger(ingressHttpsPort) || ingressHttpsPort < 1 || ingressHttpsPort > 65535)
  ) {
    throw new ExecutorCodedError(
      "HP_INGRESS_HTTPS_PORT must be an integer between 1 and 65535",
      "VALIDATION_ERROR",
    );
  }
  const panel = parsePanelIngressConfigFromEnv(env);
  const bootProfile = resolveExecutorBootProfile(env, panel);
  // One value for both the adapter's drift check and the files the binds point at.
  const siteMailDir = env.HP_SITE_MAIL_DIR?.trim() || DEFAULT_SITE_MAIL_DIR;
  const siteFilesDir = env.HP_SITE_FILES_DIR?.trim() || DEFAULT_SITE_FILES_DIR;
  const mailRelaySecretDir = env.HP_MAIL_RELAY_SECRET_DIR?.trim();
  const acmeDnsSecretDir = env.HP_ACME_DNS_SECRET_DIR?.trim();
  const sftpStateDir = env.HP_SFTP_STATE_DIR?.trim();
  const sftpPort = parseSftpPortFromEnv(env);
  const phpMyAdminConfigDir =
    env.HP_PHPMYADMIN_CONFIG_DIR?.trim() || DEFAULT_PHPMYADMIN_CONFIG_DIR;
  const phpMyAdminPort = parsePhpMyAdminPortFromEnv(env);
  const backupKeyFile = env.HP_BACKUP_KEY_FILE?.trim() || DEFAULT_BACKUP_KEY_FILE;
  const backupWorkDir = env.HP_BACKUP_WORK_DIR?.trim() || DEFAULT_BACKUP_WORK_DIR;
  const panelDumpDir = env.HP_PANEL_DUMP_DIR?.trim() || DEFAULT_PANEL_DUMP_DIR;
  // Invalid root: local targets answer local_target_unsafe, S3 and the executor are unaffected.
  const backupLocalRoot = validateLocalRepoRoot(
    env.HP_BACKUP_LOCAL_ROOT?.trim() || DEFAULT_BACKUP_LOCAL_ROOT,
    [backupWorkDir, panelDumpDir, secretsRootDir, ingressRootDir].map((dir) => path.resolve(dir)),
  );
  if (backupLocalRoot === null && !useSimulator) {
    console.error(
      JSON.stringify({
        component: "hp-docker-executor",
        status: "backup_local_root_invalid",
        code: "local_target_unsafe",
        timestamp: new Date().toISOString(),
      }),
    );
  }

  const dockerAdapter = useSimulator
    ? null
    : new DockerEngineSocketAdapter({
        dockerSocketPath: env.HP_DOCKER_SOCKET_PATH?.trim() || DEFAULT_DOCKER_SOCKET_PATH,
        secretsRootDir,
        ingressRootDir,
        traefikImage,
        ingressHttpPort,
        ...(ingressHttpsPort !== undefined ? { ingressHttpsPort } : {}),
        panel,
        expectSharedDatabase: !bootProfile.isPureEdgeNode,
        expectIngressProxy: bootProfile.shouldEnsureIngressProxy,
        siteMailDir,
        siteFilesDir,
        ...(mailRelaySecretDir ? { mailRelaySecretDir } : {}),
        ...(acmeDnsSecretDir ? { acmeDnsSecretDir } : {}),
        ...(sftpStateDir ? { sftpStateDir } : {}),
        ...(sftpPort !== undefined ? { sftpPort } : {}),
        phpMyAdminConfigDir,
        phpMyAdminPort,
        backupKeyFile,
        backupWorkDir,
        panelDumpDir,
        backupLocalRoot,
        ...(env.HP_MARIADB_ADMIN_SUBNET?.trim()
          ? { sharedDbAdminSubnet: env.HP_MARIADB_ADMIN_SUBNET.trim() }
          : {}),
      });
  const adapter =
    dockerAdapter ??
    new InMemoryDockerSimulatorAdapter({
      secretsRootDir,
      ingressRootDir,
      traefikImage,
      ingressHttpPort,
      panel,
    });
  const executor: IngressCapableDockerExecutor = adapter;

  const transport = ((env.HP_IPC_TRANSPORT ?? "uds").trim() as IpcTransportMode);
  const socketPath =
    transport === "loopback-test"
      ? undefined
      : env.HP_EXECUTOR_SOCKET_PATH?.trim() ||
        env.HP_EXECUTOR_SOCKET?.trim() ||
        env.HP_IPC_SOCKET_PATH?.trim() ||
        DEFAULT_EXECUTOR_SOCKET_PATH;

  const server = new DockerExecutorIpcServer({
    executor,
    keyring,
    transport,
    ...(socketPath !== undefined ? { socketPath } : {}),
    runtimeBackend,
    version: DEFAULT_EXECUTOR_VERSION,
  });
  server.attachLifecycleHook(adapter.selfFencingLifecycleHook);

  if (dockerAdapter) {
    // Never crashes the executor: sites then fail to start only if they ask for the mail binds.
    await ensureSiteMailFiles(siteMailDir).catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "site_mail_files_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    await ensureSiteFilesProgram(siteFilesDir).catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "site_files_program_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    // No job survives a restart; clear leftovers before accepting new ones (R82: orphans -> settle -> archives).
    await dockerAdapter.cleanupOrphanJobs().catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "orphan_job_cleanup_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    // Shells a previous executor left behind end before new sessions open (only {event, code} is logged).
    await dockerAdapter.reapTerminalShells().catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "terminal_reap_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    // What the tasks of a previous executor left running in application components ends too (ADR-0042).
    await dockerAdapter.reapAppStackTasks().catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "app_task_reap_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    await dockerAdapter.settleRestores().catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "restore_settle_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    await dockerAdapter.emptyArchives().catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "archive_cleanup_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    // The files of the addresses already published take the rules added since they were written (the request limit).
    await dockerAdapter.rerenderAppStackRoutes().catch((err: unknown) => {
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "app_routes_rerender_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
  }

  const outboundTunnel = await createOutboundExecutorTunnelFromEnv(server, env);
  const endpoint = await server.start();
  if (outboundTunnel) {
    server.attachLifecycleHook(outboundTunnel);
    outboundTunnel.start();
    console.info(
      JSON.stringify({
        component: "hp-docker-executor",
        event: "outbound_tunnel_started",
        nodeId: env.HP_NODE_ID?.trim(),
        timestamp: new Date().toISOString(),
      }),
    );
  }
  console.info(
    JSON.stringify({
      component: "hp-docker-executor",
      specId: metadata.specId,
      phase: metadata.phase,
      runtimeBackend,
      transport: endpoint.transport,
      status: "listening",
      startedAt: new Date().toISOString(),
    }),
  );

  if (dockerAdapter && !bootProfile.isPureEdgeNode) {
    // Independent of the panel ingress retry; a pull can take minutes, so startup does not wait.
    const ensureSharedDatabase = async (): Promise<void> => {
      try {
        await dockerAdapter.ensureSharedDatabase();
        console.info(
          JSON.stringify({ component: "hp-docker-executor", event: "shared_database_ready" }),
        );
        // Accounts made before the cap and the escaped grant (H4); a failure never stops startup, the next start retries.
        try {
          const counts = await dockerAdapter.upgradeDatabaseAccounts();
          console.info(JSON.stringify({ component: "hp-docker-executor", event: "database_accounts_upgraded", ...counts }));
        } catch {
          console.error(JSON.stringify({ component: "hp-docker-executor", event: "database_accounts_upgrade_failed" }));
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            component: "hp-docker-executor",
            event: "shared_database_ensure_failed",
            code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
            retryInMs: SHARED_DATABASE_RETRY_MS,
            timestamp: new Date().toISOString(),
          }),
        );
        setTimeout(() => void ensureSharedDatabase(), SHARED_DATABASE_RETRY_MS).unref();
      }
    };
    void ensureSharedDatabase();
    const ensureSftp = async (): Promise<void> => {
      try {
        const res = await dockerAdapter.ensureSftpFromState();
        if (res !== null) {
          console.info(JSON.stringify({ component: "hp-docker-executor", event: "sftp_ready" }));
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            component: "hp-docker-executor",
            event: "sftp_ensure_failed",
            code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
            retryInMs: SFTP_ENSURE_RETRY_MS,
            timestamp: new Date().toISOString(),
          }),
        );
        setTimeout(() => void ensureSftp(), SFTP_ENSURE_RETRY_MS).unref();
      }
    };
    void ensureSftp();
    void dockerAdapter.ensurePhpMyAdmin({ ifPresent: true }).catch((err: unknown) => {
      if ((err as { code?: string } | null)?.code === "NOT_SUPPORTED") {
        return;
      }
      console.error(
        JSON.stringify({
          component: "hp-docker-executor",
          event: "phpmyadmin_ensure_failed",
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
          timestamp: new Date().toISOString(),
        }),
      );
    });
    void dockerAdapter.prewarmSiteImages();
  }

  if (dockerAdapter && bootProfile.shouldEnsureIngressProxy) {
    // Never crashes the executor: failures are logged and retried until the proxy is up.
    const ensurePanelIngress = async (): Promise<void> => {
      try {
        await dockerAdapter.ensureIngressProxy();
        console.info(
          JSON.stringify({ component: "hp-docker-executor", status: "panel_ingress_ready" }),
        );
      } catch (err) {
        console.error(
          JSON.stringify({
            component: "hp-docker-executor",
            status: "panel_ingress_failed",
            code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
            retryInMs: PANEL_INGRESS_RETRY_MS,
            timestamp: new Date().toISOString(),
          }),
        );
        setTimeout(() => void ensurePanelIngress(), PANEL_INGRESS_RETRY_MS).unref();
      }
    };
    if (panel) {
      // Public resolvers, as the API's DNS check (HP_DNS_RESOLVERS overrides for the test harness).
      const servers = (env.HP_DNS_RESOLVERS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
      const lookup = async (hostname: string): Promise<{ a: string[]; aaaa: string[] }> => {
        const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
        resolver.setServers(servers.length > 0 ? servers : ["1.1.1.1", "8.8.8.8", "9.9.9.9"]);
        const none = (e: { code?: string }): string[] => {
          if (e.code === dns.NODATA || e.code === dns.NOTFOUND) return [];
          throw e;
        };
        const [a, aaaa] = await Promise.all([
          resolver.resolve4(hostname).catch(none),
          resolver.resolve6(hostname).catch(none),
        ]);
        return { a, aaaa };
      };
      let lastGate: boolean | null = null;
      const gatePanelCertificate = async (): Promise<void> => {
        const requested = await dockerAdapter.gatePanelCertificate(lookup).catch(() => lastGate);
        if (requested === null || requested === lastGate) return;
        lastGate = requested;
        console.info(
          JSON.stringify({
            component: "hp-docker-executor",
            status: requested ? "panel_certificate_requested" : "panel_certificate_waiting_for_dns",
            hostname: panel.hostname,
          }),
        );
      };
      await gatePanelCertificate();
      await ensurePanelIngress();
      setInterval(() => void gatePanelCertificate(), PANEL_CERTIFICATE_GATE_MS).unref();
    } else {
      await ensurePanelIngress();
    }
  }

  return server;
}

async function runMain(): Promise<void> {
  const server = await bootstrapDockerExecutorDaemon(process.env);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void server
      .stop()
      .then(() => {
        console.info(
          JSON.stringify({
            component: "hp-docker-executor",
            signal,
            status: "stopped",
            stoppedAt: new Date().toISOString(),
          }),
        );
        process.exit(0);
      })
      .catch(() => {
        process.exit(1);
      });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (isInvokedDirectly(import.meta.url)) {
  runMain().catch((err: unknown) => {
    const code = (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR";
    console.error(
      JSON.stringify({
        component: "hp-docker-executor",
        status: "fatal",
        code,
        timestamp: new Date().toISOString(),
      }),
    );
    process.exit(1);
  });
}
