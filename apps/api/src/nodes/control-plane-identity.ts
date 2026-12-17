import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  WireguardPublicKeySchema,
  type IpcSigningKey,
  type IpcVerificationKey,
} from "@hosting-panel/contracts";

export const CONTROL_PLANE_IDENTITY_TOKEN = Symbol.for(
  "hosting-panel.api.controlPlaneIdentity",
);

export interface ControlPlaneIdentity {
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly signingKey: Extract<IpcSigningKey, { algorithm: "ed25519" }>;
  readonly verificationKey: Extract<IpcVerificationKey, { algorithm: "ed25519" }>;
  readonly wireguardPublicKey: string | null;
}

export interface LoadControlPlaneIdentityOptions {
  readonly keyFilePath?: string | null;
  readonly privateKeyPem?: string;
  readonly keyId?: string;
  readonly wireguardPublicKey?: string | null;
}

function deriveKeyId(publicKeyPem: string, explicitKeyId?: string): string {
  const envKeyId = explicitKeyId ?? process.env["HP_CP_ED25519_KEY_ID"]?.trim();
  if (envKeyId && envKeyId.length > 0) {
    return envKeyId;
  }
  const digest = createHash("sha256").update(publicKeyPem, "utf8").digest("hex");
  return `cp-${digest.slice(0, 16)}`;
}

function resolveWireguardPublicKey(explicit?: string | null): string | null {
  const candidate =
    explicit !== undefined
      ? explicit
      : (process.env["HP_CP_WIREGUARD_PUBLIC_KEY"]?.trim() || null);
  if (!candidate) {
    return null;
  }
  return WireguardPublicKeySchema.parse(candidate);
}

function buildIdentityFromPrivatePem(
  privateKeyPem: string,
  options?: { readonly keyId?: string; readonly wireguardPublicKey?: string | null },
): ControlPlaneIdentity {
  const trimmed = privateKeyPem.trim();
  if (!trimmed) {
    throw new Error("Control Plane Ed25519 private key must not be empty");
  }
  const privateKey = createPrivateKey(trimmed);
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `Control Plane IPC key must be ed25519 (received '${String(privateKey.asymmetricKeyType)}')`,
    );
  }
  const normalizedPrivatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const keyId = deriveKeyId(publicKeyPem, options?.keyId);

  return Object.freeze({
    keyId,
    privateKeyPem: normalizedPrivatePem,
    publicKeyPem,
    signingKey: Object.freeze({
      keyId,
      algorithm: "ed25519" as const,
      privateKey,
    }),
    verificationKey: Object.freeze({
      keyId,
      algorithm: "ed25519" as const,
      publicKey,
    }),
    wireguardPublicKey: resolveWireguardPublicKey(options?.wireguardPublicKey),
  });
}

function parsePersistedKeyFile(
  rawContent: string,
  explicitKeyId?: string,
  wireguardPublicKey?: string | null,
): ControlPlaneIdentity {
  const trimmed = rawContent.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as {
      readonly keyId?: unknown;
      readonly privateKeyPem?: unknown;
    };
    if (typeof parsed.privateKeyPem !== "string" || !parsed.privateKeyPem.trim()) {
      throw new Error("Control Plane Ed25519 key file JSON is missing 'privateKeyPem'");
    }
    const fileKeyId =
      typeof parsed.keyId === "string" && parsed.keyId.trim().length > 0
        ? parsed.keyId.trim()
        : undefined;
    return buildIdentityFromPrivatePem(parsed.privateKeyPem, {
      keyId: explicitKeyId ?? fileKeyId,
      wireguardPublicKey,
    });
  }
  return buildIdentityFromPrivatePem(trimmed, {
    keyId: explicitKeyId,
    wireguardPublicKey,
  });
}

export function createEphemeralControlPlaneIdentity(
  options?: Pick<LoadControlPlaneIdentityOptions, "keyId" | "wireguardPublicKey">,
): ControlPlaneIdentity {
  const { privateKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return buildIdentityFromPrivatePem(privateKeyPem, {
    keyId: options?.keyId,
    wireguardPublicKey: options?.wireguardPublicKey,
  });
}

export async function loadOrCreateControlPlaneIdentity(
  options?: LoadControlPlaneIdentityOptions,
): Promise<ControlPlaneIdentity> {
  if (options?.privateKeyPem !== undefined) {
    return buildIdentityFromPrivatePem(options.privateKeyPem, {
      keyId: options.keyId,
      wireguardPublicKey: options.wireguardPublicKey,
    });
  }

  const keyFilePath =
    options?.keyFilePath !== undefined
      ? options.keyFilePath
      : (process.env["HP_CP_ED25519_KEY_FILE"]?.trim() || null);

  if (!keyFilePath) {
    return createEphemeralControlPlaneIdentity({
      keyId: options?.keyId,
      wireguardPublicKey: options?.wireguardPublicKey,
    });
  }

  try {
    const raw = await readFile(keyFilePath, "utf8");
    return parsePersistedKeyFile(raw, options?.keyId, options?.wireguardPublicKey);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const generated = createEphemeralControlPlaneIdentity({
    keyId: options?.keyId,
    wireguardPublicKey: options?.wireguardPublicKey,
  });

  await mkdir(path.dirname(keyFilePath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(keyFilePath, generated.privateKeyPem, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return generated;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      const existing = await readFile(keyFilePath, "utf8");
      return parsePersistedKeyFile(existing, options?.keyId, options?.wireguardPublicKey);
    }
    throw err;
  }
}
