import { createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getWorkspaceMetadata } from "@hosting-panel/config";
import type { IpcVerificationKey, IpcVerificationKeyring, RuntimeBackend } from "@hosting-panel/contracts";
import { isInvokedDirectly } from "@hosting-panel/contracts/invoked-directly";
import { HOST_AGENT_VERSION, LinuxSystemHostAdapter } from "./linux-adapter.js";
import { HostPolicyDeniedError } from "./nftables-baseline.js";
import { OutboundHostAgentTunnelClient } from "./outbound-connector.js";
import {
  DEFAULT_HOST_AGENT_SOCKET_PATH,
  HostAgentIpcServer,
  type HostAgentTransportConfig,
} from "./server.js";
import { InMemoryHostSimulatorAdapter } from "./simulator-adapter.js";

export interface BootstrapHostAgentEnv {
  readonly HP_RUNTIME_BACKEND?: string;
  readonly HP_IPC_TRANSPORT?: string;
  readonly HP_HOST_AGENT_SOCKET_PATH?: string;
  readonly HP_HOST_AGENT_SOCKET?: string;
  readonly HP_HOST_AGENT_PIPE?: string;
  readonly HP_IPC_KEY_ID?: string;
  readonly HP_IPC_KEY_FILE?: string;
  readonly HP_IPC_KEY?: string;
  readonly HP_IPC_HMAC_SECRET?: string;
  readonly HP_IPC_SECRET?: string;
  readonly HP_IPC_ED25519_PUBLIC_KEY_PEM?: string;
  readonly HP_IPC_ED25519_PUBLIC_KEY_FILE?: string;
  readonly HP_CONTROL_PLANE_URL?: string;
  readonly HP_NODE_ID?: string;
  readonly HP_NODE_ED25519_KEY_FILE?: string;
  readonly HP_NODE_ED25519_KEY_ID?: string;
  readonly HP_CP_ED25519_PUBKEY_FILE?: string;
  readonly HP_CP_ED25519_KEY_ID?: string;
  readonly HP_NFTABLES_RULESET_PATH?: string;
  readonly HP_STORAGE_PATH?: string;
  readonly HP_DOCKER_DATA_ROOT?: string;
}

async function loadIpcKeyringFromEnv(
  env: BootstrapHostAgentEnv,
): Promise<IpcVerificationKeyring> {
  const keyId = (env.HP_IPC_KEY_ID ?? "ipc-v1").trim() || "ipc-v1";
  const keyring: Record<string, IpcVerificationKey> = {};

  const cpPubKeyFile = env.HP_CP_ED25519_PUBKEY_FILE?.trim();
  const cpKeyId = env.HP_CP_ED25519_KEY_ID?.trim();
  if (cpPubKeyFile) {
    let cpPubKeyPem: string;
    try {
      cpPubKeyPem = (await readFile(cpPubKeyFile, "utf8")).trim();
    } catch {
      throw new HostPolicyDeniedError("Failed to load Control Plane Ed25519 public key file");
    }
    try {
      const keyObj = createPublicKey(cpPubKeyPem);
      if (keyObj.asymmetricKeyType !== "ed25519") {
        throw new Error("not ed25519");
      }
    } catch {
      throw new HostPolicyDeniedError("Configured Control Plane Ed25519 public key is invalid");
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

  const inlineEd25519Pem = env.HP_IPC_ED25519_PUBLIC_KEY_PEM?.trim();
  const ed25519File = env.HP_IPC_ED25519_PUBLIC_KEY_FILE?.trim();
  const keyFile = env.HP_IPC_KEY_FILE?.trim();
  const inlineSecret = (
    env.HP_IPC_KEY ??
    env.HP_IPC_HMAC_SECRET ??
    env.HP_IPC_SECRET
  )?.trim();
  const hasExplicitIpcSource = Boolean(inlineEd25519Pem || ed25519File || keyFile || inlineSecret);

  if (inlineEd25519Pem || ed25519File) {
    const pem = inlineEd25519Pem ?? (await readFile(ed25519File!, "utf8")).trim();
    const keyObj = createPublicKey(pem);
    if (keyObj.asymmetricKeyType !== "ed25519") {
      throw new HostPolicyDeniedError("Configured IPC Ed25519 public key is invalid");
    }
    if (!(keyId in keyring)) {
      keyring[keyId] = {
        keyId,
        algorithm: "ed25519",
        publicKey: pem,
      };
    }
  } else {
    let secret: string | null;
    if (keyFile) {
      secret = (await readFile(keyFile, "utf8")).trim();
    } else if (inlineSecret) {
      secret = inlineSecret;
    } else if (Object.keys(keyring).length === 0) {
      secret = (await readFile("/etc/hosting-panel/ipc.key", "utf8")).trim();
    } else {
      try {
        secret = (await readFile("/etc/hosting-panel/ipc.key", "utf8")).trim();
      } catch {
        secret = null;
      }
    }

    if (secret !== null) {
      if (!secret || Buffer.byteLength(secret, "utf8") < 16) {
        throw new HostPolicyDeniedError("IPC HMAC key material must be at least 16 bytes");
      }
      if (!(keyId in keyring)) {
        keyring[keyId] = {
          keyId,
          algorithm: "hmac-sha256",
          secret,
        };
      }
    } else if (hasExplicitIpcSource) {
      throw new HostPolicyDeniedError("IPC HMAC key material must be at least 16 bytes");
    }
  }

  if (Object.keys(keyring).length === 0) {
    throw new HostPolicyDeniedError("Failed to load required IPC key material");
  }

  return Object.freeze(keyring);
}

export async function createOutboundHostAgentTunnelFromEnv(
  server: HostAgentIpcServer,
  env: BootstrapHostAgentEnv = process.env,
): Promise<OutboundHostAgentTunnelClient | null> {
  const controlPlaneUrl = env.HP_CONTROL_PLANE_URL?.trim() ?? "";
  const nodeId = env.HP_NODE_ID?.trim() ?? "";
  const nodeKeyFile = env.HP_NODE_ED25519_KEY_FILE?.trim() ?? "";
  const cpPubKeyFile = env.HP_CP_ED25519_PUBKEY_FILE?.trim() ?? "";

  if (!controlPlaneUrl && !nodeId && !nodeKeyFile) {
    return null;
  }

  const hasCpKeyConfig = Boolean(
    cpPubKeyFile ||
      env.HP_CP_ED25519_KEY_ID?.trim() ||
      env.HP_IPC_ED25519_PUBLIC_KEY_FILE?.trim() ||
      env.HP_IPC_ED25519_PUBLIC_KEY_PEM?.trim(),
  );

  if (!controlPlaneUrl || !nodeId || !nodeKeyFile || !hasCpKeyConfig) {
    throw new HostPolicyDeniedError(
      "Incomplete outbound tunnel configuration: HP_CONTROL_PLANE_URL, HP_NODE_ID, HP_NODE_ED25519_KEY_FILE, and HP_CP_ED25519_PUBKEY_FILE are required together",
    );
  }

  let privateKeyPem: string;
  try {
    privateKeyPem = (await readFile(nodeKeyFile, "utf8")).trim();
  } catch {
    throw new HostPolicyDeniedError("Failed to load Node Ed25519 private key file");
  }

  const nodeKeyId = env.HP_NODE_ED25519_KEY_ID?.trim() || nodeId;
  return new OutboundHostAgentTunnelClient({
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

function buildTransportConfigFromEnv(env: BootstrapHostAgentEnv): HostAgentTransportConfig {
  const transport = (env.HP_IPC_TRANSPORT ?? "uds").trim();
  if (transport === "uds") {
    return {
      transport: "uds",
      socketPath:
        env.HP_HOST_AGENT_SOCKET_PATH?.trim() ||
        env.HP_HOST_AGENT_SOCKET?.trim() ||
        DEFAULT_HOST_AGENT_SOCKET_PATH,
    };
  }
  if (transport === "pipe") {
    const pipePath = env.HP_HOST_AGENT_PIPE?.trim() ?? "";
    return {
      transport: "pipe",
      pipePath,
    };
  }
  if (transport === "loopback-test") {
    return {
      transport: "loopback-test",
      host: "127.0.0.1",
      port: 0,
    };
  }

  throw new HostPolicyDeniedError(
    `Unsupported HP_IPC_TRANSPORT '${transport}'; expected uds, pipe, or loopback-test`,
  );
}

export async function createHostAgentDaemonFromEnv(
  env: BootstrapHostAgentEnv = process.env,
): Promise<HostAgentIpcServer> {
  const rawBackend = (env.HP_RUNTIME_BACKEND ?? "linux-systemd").trim();
  if (rawBackend !== "linux-systemd" && rawBackend !== "local-simulator") {
    throw new HostPolicyDeniedError(
      `Unsupported HP_RUNTIME_BACKEND '${rawBackend}' for host-agent daemon`,
    );
  }
  const runtimeBackend: RuntimeBackend = rawBackend;
  const keyring = await loadIpcKeyringFromEnv(env);
  const transportConfig = buildTransportConfigFromEnv(env);

  const adapter =
    runtimeBackend === "local-simulator"
      ? new InMemoryHostSimulatorAdapter({
          nftablesRulesetPath: env.HP_NFTABLES_RULESET_PATH?.trim() || undefined,
        })
      : new LinuxSystemHostAdapter({
          storagePath: env.HP_STORAGE_PATH?.trim() || undefined,
          nftablesRulesetPath: env.HP_NFTABLES_RULESET_PATH?.trim() || undefined,
          dockerDataRoot: env.HP_DOCKER_DATA_ROOT?.trim() || undefined,
        });

  const server = new HostAgentIpcServer({
    adapter,
    keyring,
    runtimeBackend,
    transportConfig,
  });

  const outboundTunnel = await createOutboundHostAgentTunnelFromEnv(server, env);
  if (outboundTunnel) {
    server.attachLifecycleHook(outboundTunnel);
  }

  return server;
}

async function runMain(): Promise<void> {
  const metadata = getWorkspaceMetadata("phase-2");
  const server = await createHostAgentDaemonFromEnv(process.env);
  const endpoint = await server.start();

  console.info(
    JSON.stringify({
      event: "host_agent.started",
      specId: metadata.specId,
      phase: metadata.phase,
      version: HOST_AGENT_VERSION,
      transport: endpoint.transport,
      timestamp: new Date().toISOString(),
    }),
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void server
      .stop()
      .then(() => {
        console.info(
          JSON.stringify({
            event: "host_agent.stopped",
            signal,
            timestamp: new Date().toISOString(),
          }),
        );
        process.exit(0);
      })
      .catch(() => {
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (isInvokedDirectly(import.meta.url)) {
  runMain().catch((err: unknown) => {
    console.error(
      JSON.stringify({
        event: "host_agent.fatal",
        reason: err instanceof Error ? err.message : "Failed to initialize host-agent",
        timestamp: new Date().toISOString(),
      }),
    );
    process.exit(1);
  });
}
